package expo.modules.t3agentnotifications

import android.app.NotificationChannel
import android.app.Notification
import android.app.AlarmManager
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.RemoteInput
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.ProcessLifecycleOwner
import com.google.firebase.messaging.RemoteMessage
import expo.modules.notifications.service.ExpoFirebaseMessagingService
import java.security.MessageDigest

class AgentMessagingService : ExpoFirebaseMessagingService() {
  override fun onMessageReceived(remoteMessage: RemoteMessage) {
    if (remoteMessage.data["quotient_relay"] == "1") {
      RelayAlertStore.receive(this, remoteMessage.data)
      return
    }
    when (remoteMessage.data["t3_kind"]) {
      "agent_activity" -> AgentNotifications.receive(this, remoteMessage.data)
      "quotient_private_push" -> AgentNotifications.receivePrivatePush(this, remoteMessage.data)
      else -> super.onMessageReceived(remoteMessage)
    }
  }
}

class AgentActivityDismissReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    AgentNotifications.dismiss(context)
  }
}

class AgentActivityExpiryReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    AgentNotifications.expire(context)
  }
}

/** Handles data pushes natively so delivery does not depend on a running JS bridge. */
object AgentNotifications {
  private const val PRIVATE_PUSH_STORE = "quotient-private-push"
  private const val PRIVATE_PUSH_CHANNEL = "quotient-private-runs"
  private const val USAGE_PATH = "/settings/usage"
  private val REPLY_KINDS = setOf("completed", "blocked")
  private val ANSWER_FIELDS = listOf("environmentId", "threadId", "eventId", "requestId", "kind")
  private const val STORE = "t3-agent-notifications"
  private const val ACTIVITY_CHANNEL = "agent-activity"
  private const val ALERT_CHANNEL = "agent-alerts"
  private const val ACTIVITY_TAG = "t3-agent-activity"
  private const val ALERT_TAG = "t3-agent-alert"
  private const val ALERT_THREAD_TAG = "$ALERT_TAG-thread:"
  private const val ACTIVITY_ID = 73001
  private const val MAX_MESSAGE_AGE_MS = 10 * 60 * 1000L
  private const val RUNNING_LIFETIME_MS = 2 * 60 * 60 * 1000L
  private const val MAX_LIFETIME_MS = 24 * 60 * 60 * 1000L

  @Synchronized
  fun configurePrivatePush(context: Context, environment: String, scheme: String?) {
    val prefs = context.getSharedPreferences(PRIVATE_PUSH_STORE, Context.MODE_PRIVATE)
    if (scheme != null) {
      prefs.edit().putString("scheme:$environment", scheme).apply()
    } else {
      prefs.edit().remove("scheme:$environment").apply()
      PushAnswers.set(context, environment, null, null)
      val prefix = "$PRIVATE_PUSH_STORE:${Uri.encode(environment)}:"
      manager(context).activeNotifications.filter { it.tag?.startsWith(prefix) == true }
        .forEach { manager(context).cancel(it.tag, it.id) }
    }
  }

  fun receivePrivatePush(context: Context, data: Map<String, String>) {
    if (!postPrivatePush(context, data) || data["kind"] != "approval") return
    // Outside the lock: this asks the server, which may be slow or out of reach.
    val approval = PushAnswers.describe(context, data) ?: return
    describePrivatePush(context, data, approval)
  }

  /** Alerts at once with the generic text; false when nothing was shown. */
  @Synchronized
  private fun postPrivatePush(context: Context, data: Map<String, String>): Boolean {
    val environment = boundedId(data["environmentId"]) ?: return false
    val usage = data["kind"] == "usage"
    val thread = if (usage) null else boundedId(data["threadId"]) ?: return false
    val event = boundedId(data["eventId"]) ?: return false
    val prefs = context.getSharedPreferences(PRIVATE_PUSH_STORE, Context.MODE_PRIVATE)
    if (!prefs.contains("scheme:$environment")) return false
    val seenKey = "seen:$environment"
    val seen = prefs.getString(seenKey, null)?.lines().orEmpty()
    if (event in seen) return false
    val path = if (thread == null) USAGE_PATH else "/threads/${Uri.encode(environment)}/${Uri.encode(thread)}"
    val foreground = ProcessLifecycleOwner.get().lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)
    if (foreground && !usage && (data["kind"] != "approval" || path == threadOnScreen)) return false
    if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) return false
    val message = when (data["kind"]) {
      "approval" -> context.getString(R.string.quotient_push_approval)
      "completed" -> context.getString(R.string.quotient_push_completed)
      "blocked" -> context.getString(R.string.quotient_push_blocked)
      "quota" -> context.getString(R.string.quotient_push_quota)
      "usage" -> usageMessage(context, data) ?: return false
      else -> return false
    }
    if (data["kind"] == "approval" && boundedId(data["requestId"]) == null) return false
    if (Build.VERSION.SDK_INT >= 26) {
      manager(context).createNotificationChannel(
        NotificationChannel(PRIVATE_PUSH_CHANNEL, context.getString(R.string.quotient_push_channel), NotificationManager.IMPORTANCE_HIGH)
      )
    }
    val actions = if (thread != null && data["kind"] in REPLY_KINDS && PushAnswers.available(context, environment)) {
      listOf(answerAction(context, data, PushAnswers.REPLY))
    } else {
      emptyList()
    }
    if (!notifyPrivatePush(context, data, message, actions)) return false
    prefs.edit().putString(seenKey, (seen.takeLast(127) + event).joinToString("\n")).apply()
    return true
  }

  private fun privatePushTag(data: Map<String, String>) =
    "$PRIVATE_PUSH_STORE:${Uri.encode(data["environmentId"])}:${data["eventId"]}"

  private fun privatePushShown(context: Context, data: Map<String, String>): Boolean {
    val tag = privatePushTag(data)
    return manager(context).activeNotifications.any { it.tag == tag }
  }

  /** Shows what would be approved. Only then can it be approved from here. */
  @Synchronized
  private fun describePrivatePush(context: Context, data: Map<String, String>, approval: PushAnswers.Approval) {
    // Opened or dismissed while the server was asked: do not bring it back.
    if (!privatePushShown(context, data)) return
    notifyPrivatePush(context, data, approval.text, approvalActions(context, data, approval))
  }

  private fun approvalActions(context: Context, data: Map<String, String>, approval: PushAnswers.Approval) = listOfNotNull(
    if (approval.allow) answerAction(context, data, PushAnswers.ALLOW, approval) else null,
    if (approval.deny) answerAction(context, data, PushAnswers.DENY, approval) else null
  )

  private fun notifyPrivatePush(
    context: Context,
    data: Map<String, String>,
    text: String,
    actions: List<NotificationCompat.Action>
  ): Boolean {
    val environment = data["environmentId"] ?: return false
    val scheme = context.getSharedPreferences(PRIVATE_PUSH_STORE, Context.MODE_PRIVATE)
      .getString("scheme:$environment", null) ?: return false
    val thread = data["threadId"]?.takeIf { data["kind"] != "usage" }
    val path = if (thread == null) USAGE_PATH else "/threads/${Uri.encode(environment)}/${Uri.encode(thread)}"
    val tag = privatePushTag(data)
    val approvalId = data["requestId"]?.takeIf { data["kind"] == "approval" }
    val open = contentIntent(context, scheme, path, tag.hashCode(), approvalId) ?: return false
    val builder = base(context, PRIVATE_PUSH_CHANNEL)
      .setPriority(NotificationCompat.PRIORITY_HIGH)
      .setContentTitle(context.getString(R.string.quotient_push_title))
      .setContentText(text)
      .setStyle(NotificationCompat.BigTextStyle().bigText(text))
      .setContentIntent(open)
      .setAutoCancel(true)
      .setOnlyAlertOnce(true)
    actions.forEach { builder.addAction(it) }
    manager(context).notify(tag, 0, builder.build())
    return true
  }

  private fun answerAction(
    context: Context,
    data: Map<String, String>,
    action: String,
    approval: PushAnswers.Approval? = null
  ): NotificationCompat.Action {
    // The data URI tells the intents of two notifications apart; extras do not count for that.
    val intent = Intent(context, PushAnswerReceiver::class.java).setAction(action)
      .setData(Uri.fromParts("quotient-answer", privatePushTag(data), null))
    ANSWER_FIELDS.forEach { name -> data[name]?.let { intent.putExtra(name, it) } }
    approval?.let {
      intent.putExtra("description", it.text).putExtra("allow", it.allow.toString()).putExtra("deny", it.deny.toString())
    }
    val reply = action == PushAnswers.REPLY
    // Android writes the typed text into the reply's intent, so that one has to be mutable.
    val mutability = when {
      !reply -> PendingIntent.FLAG_IMMUTABLE
      Build.VERSION.SDK_INT >= 31 -> PendingIntent.FLAG_MUTABLE
      else -> 0
    }
    val pending = PendingIntent.getBroadcast(context, 0, intent, PendingIntent.FLAG_UPDATE_CURRENT or mutability)
    val label = context.getString(
      when (action) {
        PushAnswers.ALLOW -> R.string.quotient_push_allow
        PushAnswers.DENY -> R.string.quotient_push_deny
        else -> R.string.quotient_push_reply
      }
    )
    val builder = NotificationCompat.Action.Builder(0, label, pending)
      .setAuthenticationRequired(true)
      .setAllowGeneratedReplies(false)
    if (reply) builder.addRemoteInput(RemoteInput.Builder(PushAnswers.TEXT).setLabel(label).build())
    return builder.build()
  }

  internal fun answerData(intent: Intent): Map<String, String> =
    (ANSWER_FIELDS + listOf("description", "allow", "deny"))
      .mapNotNull { name -> intent.getStringExtra(name)?.let { name to it } }.toMap()

  @Synchronized
  internal fun answered(context: Context, data: Map<String, String>) {
    manager(context).cancel(privatePushTag(data), 0)
  }

  /** Says why the answer did not go through and keeps the buttons, with what the user had typed. */
  @Synchronized
  internal fun answerFailed(context: Context, data: Map<String, String>, reason: Int, typed: String?) {
    val description = data["description"]
    val actions = if (description == null) {
      listOf(answerAction(context, data, PushAnswers.REPLY))
    } else {
      approvalActions(
        context,
        data,
        PushAnswers.Approval(description, data["allow"] == "true", data["deny"] == "true")
      )
    }
    val text = listOfNotNull(context.getString(reason), description ?: typed).joinToString("\n")
    notifyPrivatePush(context, data, text, actions)
  }

  private fun usageMessage(context: Context, data: Map<String, String>): String? {
    val provider = boundedId(data["usageProvider"])?.take(40)?.replaceFirstChar { it.uppercase() } ?: return null
    val percent = data["usagePercent"]?.toIntOrNull()?.takeIf { it in 0..100 } ?: return null
    val text = when (data["usageLimit"]) {
      "session" -> R.string.quotient_push_usage_session
      "weekly" -> R.string.quotient_push_usage_weekly
      else -> R.string.quotient_push_usage_other
    }
    return context.getString(text, provider, percent)
  }

  private fun boundedId(value: String?): String? =
    value?.takeIf { it.isNotBlank() && it.length <= 256 && it.none { ch -> ch.isISOControl() } }

  @Synchronized
  fun configure(
    context: Context,
    deviceId: String,
    userId: String,
    scheme: String,
    ongoingEnabled: Boolean
  ) {
    val prefs = context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
    // JS identity is empty on a cold start. Compare the durable identity here
    // so reopening preserves cards, dismissal and replay history for this user.
    if (prefs.getString("userId", null) != userId ||
      prefs.getString("deviceId", null) != deviceId
    ) {
      clear(context)
    }
    val wasEnabled = prefs.getBoolean("ongoing", false)
    prefs.edit().putString(
      "deviceId",
      deviceId
    ).putString("userId", userId).putString("scheme", scheme)
      .putBoolean("enabled", true).putBoolean("ongoing", ongoingEnabled).apply()
    if (ongoingEnabled && !wasEnabled) prefs.edit().putBoolean("dismissed", false).apply()
    if (!ongoingEnabled) cancelActivity(context)
    channels(context)
  }

  @Synchronized
  fun clear(context: Context) {
    cancelActivity(context)
    context.getSharedPreferences(STORE, Context.MODE_PRIVATE).edit().clear().apply()
    val manager = manager(context)
    manager.activeNotifications.filter {
      it.tag == ACTIVITY_TAG || it.tag == ALERT_TAG ||
        it.tag?.startsWith(ALERT_THREAD_TAG) == true ||
        it.tag?.startsWith("$ALERT_TAG-summary:") == true
    }
      .forEach { manager.cancel(it.tag, it.id) }
  }

  @Volatile private var threadOnScreen: String? = null

  fun setThreadOnScreen(path: String?) {
    threadOnScreen = path
  }

  @Synchronized
  fun dismiss(context: Context) {
    context.getSharedPreferences(
      STORE,
      Context.MODE_PRIVATE
    ).edit().putBoolean("dismissed", true).apply()
    cancelActivity(context)
  }

  @Synchronized
  fun expire(context: Context, now: Long = System.currentTimeMillis()) {
    val expiresAt = context.getSharedPreferences(
      STORE,
      Context.MODE_PRIVATE
    ).getLong("expiresAt", 0)
    // An already-dispatched alarm must not remove a newer run's card.
    if (expiresAt > 0 && expiresAt <= now) cancelActivity(context)
  }

  @Synchronized
  fun receive(context: Context, data: Map<String, String>) {
    val prefs = context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
    val updatedAt = data["updated_at"]?.toLongOrNull() ?: return
    val deviceId = prefs.getString("deviceId", null)
    val userId = prefs.getString("userId", null)
    val registered = prefs.getBoolean("enabled", false) &&
      deviceId != null && userId != null &&
      data["device_id"] == deviceId &&
      data["user_hash"] == userHash(userId, deviceId)
    val fresh = System.currentTimeMillis() - updatedAt in -MAX_MESSAGE_AGE_MS..MAX_MESSAGE_AGE_MS
    if (registered && fresh && NotificationManagerCompat.from(context).areNotificationsEnabled()) {
      channels(context)
      val scheme = prefs.getString("scheme", "quotient") ?: "quotient"
      val alerted = showAlert(context, prefs, scheme, data)
      updateActivity(context, prefs, data, updatedAt, alerted)
    }
  }

  // The relay sends this hash instead of the account id, which FCM would see.
  private fun userHash(userId: String, deviceId: String): String =
    MessageDigest.getInstance("SHA-256").digest("$userId:$deviceId".toByteArray())
      .joinToString("") { "%02x".format(it) }

  private fun showAlert(
    context: Context,
    prefs: SharedPreferences,
    scheme: String,
    data: Map<String, String>
  ): Boolean {
    // Queue retries carry the same alert id. Keep a bounded history even when
    // notification A is retried after notification B has already arrived.
    val alertId = data["alert_id"]
    val seen = prefs.getString("seenAlertsOrdered", null)?.split('\n')
      ?: prefs.getStringSet("seenAlerts", emptySet()).orEmpty().toList()
    if (alertId != null && alertId !in seen) {
      // Consume suppressed alerts so retries cannot resurface them later.
      val resumed = ProcessLifecycleOwner.get().lifecycle.currentState.isAtLeast(
        Lifecycle.State.RESUMED
      )
      val visibleThread = threadOnScreen
      val onScreen = resumed && visibleThread != null && data["alert_path"] == visibleThread
      val current = advanceThreadAlert(prefs, data)
      if (!onScreen && current) {
        postAlert(context, scheme, data, alertId)
      }
      prefs.edit().remove("seenAlerts").putString(
        "seenAlertsOrdered",
        (seen.takeLast(63) + alertId).joinToString("\n")
      ).apply()
      // Android drops posts to a blocked channel, so that alert shows nothing.
      return !onScreen && current && (
        Build.VERSION.SDK_INT < 26 ||
          manager(context).getNotificationChannel(ALERT_CHANNEL)?.importance !=
          NotificationManager.IMPORTANCE_NONE
        )
    }
    return false
  }

  private fun postAlert(
    context: Context,
    scheme: String,
    data: Map<String, String>,
    alertId: String
  ) {
    val title = data["alert_title"].orEmpty().take(120)
    // Grouped alerts list up to five 120-character thread titles.
    val body = data["alert_body"].orEmpty().take(608)
    val threadGroup = data["alert_group"]?.takeIf { it.isNotBlank() }
    // alert_id is unique per turn; keying on the thread makes its next alert replace this one.
    // The tag carries the whole group, since distinct groups can share a String hash.
    val tag = threadGroup?.let { "$ALERT_THREAD_TAG$it" } ?: ALERT_TAG
    val id = if (threadGroup != null) 0 else alertId.hashCode()
    val group = threadGroup ?: ALERT_TAG
    val notification = base(context, ALERT_CHANNEL)
      .setContentTitle(title).setContentText(body)
      .setStyle(NotificationCompat.BigTextStyle().bigText(body))
      .setAutoCancel(true)
      .setGroup(group)
      .setContentIntent(
        contentIntent(context, scheme, data["alert_path"], (threadGroup ?: alertId).hashCode()),
      )
      .build()
    manager(context).notify(tag, id, notification)
    postGroupSummary(context, scheme, group, data)
  }

  // updated_at is when the relay read the thread's current state, so unlike the turn's own
  // time it never moves backward: a push stamped earlier than the thread's last alert is late.
  private fun advanceThreadAlert(prefs: SharedPreferences, data: Map<String, String>): Boolean {
    val group = data["alert_group"]?.takeIf { it.isNotBlank() }
    val at = data["updated_at"]?.toLongOrNull()
    if (group == null || at == null) return true
    val times = prefs.getString("threadAlertTimes", null)?.lines().orEmpty()
      .mapNotNull { line ->
        val parts = line.split('\t', limit = 2)
        parts.getOrNull(1)?.let { key -> parts[0].toLongOrNull()?.let { key to it } }
      }
      .toMap()
    val late = at < (times[group] ?: Long.MIN_VALUE)
    if (!late) {
      val kept = (times - group).entries.toList().takeLast(63).map { "${it.value}\t${it.key}" }
      prefs.edit().putString("threadAlertTimes", (kept + "$at\t$group").joinToString("\n")).apply()
    }
    return !late
  }

  private fun postGroupSummary(
    context: Context,
    scheme: String,
    group: String,
    data: Map<String, String>
  ) {
    val children = manager(context).activeNotifications.filter {
      it.tag == ALERT_TAG && it.notification.group == group
    }
    if (children.size <= 1) return
    val style = NotificationCompat.InboxStyle()
    children.forEach {
      style.addLine(it.notification.extras.getCharSequence(android.app.Notification.EXTRA_TEXT))
    }
    val summary = base(context, ALERT_CHANNEL)
      .setContentTitle(data["alert_title"].orEmpty().take(120))
      .setContentText(data["alert_body"].orEmpty().take(608))
      .setStyle(style)
      .setGroup(group)
      .setGroupSummary(true)
      .setSilent(true)
      .setAutoCancel(true)
      .setContentIntent(contentIntent(context, scheme, data["alert_path"], 0))
      .build()
    manager(context).notify("$ALERT_TAG-summary:$group", 0, summary)
  }

  /**
   * Renders a relay-shaped payload without the registration, freshness and
   * foreground checks, for the showcase capture's staged notifications.
   */
  @Synchronized
  fun showcase(context: Context, scheme: String, data: Map<String, String>) {
    channels(context)
    data["alert_id"]?.let { postAlert(context, scheme, data, it) }
    showActivity(context, scheme, data, data["active"] == "true", RUNNING_LIFETIME_MS)
  }

  private fun updateActivity(
    context: Context,
    prefs: SharedPreferences,
    data: Map<String, String>,
    updatedAt: Long,
    alerted: Boolean
  ) {
    val terminal = singleTerminal(data)
    // Only a one-row card on the alert's own thread is known to show nothing more
    // than the alert. Grouped alerts and cards with other rows stay visible.
    val covered = terminal?.takeIf { alerted && data["alert_path"] == data["activity_path"] }
    if (covered != null) coverTerminal(prefs, covered, updatedAt)
    if (updatedAt < prefs.getLong("lastUpdate", 0)) {
      // A newer replay of this same finish may already show the card.
      if (isCovered(prefs, prefs.getString("lastTerminal", null))) cancelActivity(context)
      return
    }
    prefs.edit().putLong("lastUpdate", updatedAt).putString("lastTerminal", terminal).apply()
    val active = data["active"] == "true"
    // Use absolute state expiry: a replay must not extend a finished card or
    // make an abandoned host look active indefinitely. Older relays omit it.
    val expiresAt = data["activity_expires_at"]?.toLongOrNull()
      ?: if (active) updatedAt + RUNNING_LIFETIME_MS else 0L
    val remainingMs = (expiresAt - System.currentTimeMillis()).coerceAtMost(MAX_LIFETIME_MS)
    val wasActive = prefs.getBoolean("lastActive", false)
    prefs.edit().putBoolean("lastActive", active).apply()
    if (remainingMs <= 0 || !prefs.getBoolean("ongoing", false)) {
      cancelActivity(context)
      prefs.edit().putBoolean("dismissed", false).apply()
      return
    }
    // Dismissing a run includes its finished card. A new run, or toggling
    // activity off/on, arms it again; terminal replays stay dismissed.
    if (active && !wasActive) prefs.edit().putBoolean("dismissed", false).apply()
    if (prefs.getBoolean("dismissed", false) || isCovered(prefs, terminal)) {
      cancelActivity(context)
    } else {
      val scheme = prefs.getString("scheme", "quotient") ?: "quotient"
      showActivity(context, scheme, data, active, remainingMs)
    }
  }

  /** Identifies a finished one-thread card by its path, phase and absolute expiry. */
  private fun singleTerminal(data: Map<String, String>): String? {
    val phase = data["activity_phase"]
    val finished = phase == "completed" || phase == "failed"
    val single = data.containsKey("activity_line_0") && !data.containsKey("activity_line_1")
    val expiresAt = data["activity_expires_at"]
    return "${data["activity_path"]}\n$phase\n$expiresAt"
      .takeIf { finished && single && expiresAt != null }
  }

  private fun isCovered(prefs: SharedPreferences, terminal: String?) =
    terminal != null && terminal == prefs.getString("coveredTerminal", null)

  private fun coverTerminal(prefs: SharedPreferences, terminal: String?, updatedAt: Long) {
    if (updatedAt >= prefs.getLong("lastUpdate", 0) ||
      prefs.getString("lastTerminal", null) == terminal
    ) {
      prefs.edit().putString("coveredTerminal", terminal).apply()
    }
  }

  private fun showActivity(
    context: Context,
    scheme: String,
    data: Map<String, String>,
    active: Boolean,
    remainingMs: Long
  ) {
    val dismissIntent = PendingIntent.getBroadcast(
      context,
      ACTIVITY_ID,
      Intent(context, AgentActivityDismissReceiver::class.java),
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )
    val presentation = ActivityPresentation(data, active)
    val openThread = contentIntent(context, scheme, data["activity_path"], ACTIVITY_ID)
    // Retained results still need Android's ongoing flag to remain promoted.
    val ongoing = active || Build.VERSION.SDK_INT >= 36
    val builder = base(context, ACTIVITY_CHANNEL)
      .setOngoing(ongoing).setOnlyAlertOnce(true).setSilent(true)
      .setTimeoutAfter(remainingMs)
      // Live Updates must remain uncolorized to qualify for promotion.
      .setColorized(false)
      .setRequestPromotedOngoing(ongoing)
      .setShortCriticalText(if (ongoing) presentation.chip else null)
      .setContentIntent(openThread)
      .setDeleteIntent(dismissIntent)
    presentation.applyTo(builder, context)
    val action = presentation.action
    if (action != null && openThread != null) builder.addAction(0, action, openThread)
    if (ongoing) builder.addAction(0, "Dismiss", dismissIntent)
    manager(context).notify(ACTIVITY_TAG, ACTIVITY_ID, builder.build())
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
      // Notification timeouts were added in API 26. One inexact alarm also
      // expires cards on Android 7, including when the app process has exited.
      // No exact-alarm permission, foreground service or periodic work needed.
      val expiresAt = System.currentTimeMillis() + remainingMs
      context.getSharedPreferences(STORE, Context.MODE_PRIVATE).edit()
        .putLong("expiresAt", expiresAt).apply()
      context.getSystemService(
        AlarmManager::class.java
      ).setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, expiresAt, expiryIntent(context))
    }
  }

  private fun expiryIntent(context: Context): PendingIntent = PendingIntent.getBroadcast(
    context,
    ACTIVITY_ID,
    Intent(context, AgentActivityExpiryReceiver::class.java),
    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
  )

  private fun cancelActivity(context: Context) {
    manager(context).cancel(ACTIVITY_TAG, ACTIVITY_ID)
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
      context.getSystemService(AlarmManager::class.java).cancel(expiryIntent(context))
      context.getSharedPreferences(STORE, Context.MODE_PRIVATE).edit().remove("expiresAt").apply()
    }
  }

  private fun manager(context: Context) = context.getSystemService(NotificationManager::class.java)

  private fun channels(context: Context) {
    if (Build.VERSION.SDK_INT >= 26) {
      manager(context).createNotificationChannels(
        listOf(
          NotificationChannel(ALERT_CHANNEL, "Agent alerts", NotificationManager.IMPORTANCE_HIGH),
          NotificationChannel(
            ACTIVITY_CHANNEL,
            "Ongoing agent activity",
            NotificationManager.IMPORTANCE_LOW
          ),
        )
      )
    }
  }

  private fun base(context: Context, channel: String): NotificationCompat.Builder =
    NotificationCompat.Builder(context, channel)
      .setPriority(
        if (channel ==
          ALERT_CHANNEL
        ) {
          NotificationCompat.PRIORITY_HIGH
        } else {
          NotificationCompat.PRIORITY_LOW
        }
      )
      .setDefaults(if (channel == ALERT_CHANNEL) Notification.DEFAULT_ALL else 0)
      .setSmallIcon(R.drawable.agent_activity_mark)
      .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
      .setShowWhen(false)

  private fun contentIntent(
    context: Context,
    scheme: String,
    path: String?,
    id: Int,
    approvalId: String? = null
  ): PendingIntent? {
    val threadPath = path?.takeIf { it.startsWith("/threads/") || it == USAGE_PATH }
    val route = threadPath?.takeUnless { it.contains('?') || it.contains('#') } ?: "/"
    val intent = context.packageManager.getLaunchIntentForPackage(context.packageName)
      ?: return null
    val uri = Uri.parse("$scheme:/$route").buildUpon()
    if (approvalId != null) uri.appendQueryParameter("approvalId", approvalId)
    intent.setAction(Intent.ACTION_VIEW).setData(uri.build())
      .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
    return PendingIntent.getActivity(
      context,
      id,
      intent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )
  }
}
