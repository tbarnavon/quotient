package expo.modules.t3quotientlink

import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.TimeUnit

internal fun interface Cancellable {
  fun cancel()
}

internal interface Clock {
  fun now(): Long
  fun schedule(delay: Long, task: () -> Unit): Cancellable
  fun close()
}

internal class SystemClock : Clock {
  private val executor = ScheduledThreadPoolExecutor(1) { task -> Thread(task, "quotient-link-timer").apply { isDaemon = true } }
    .apply { removeOnCancelPolicy = true }

  override fun now() = System.currentTimeMillis()

  override fun schedule(delay: Long, task: () -> Unit): Cancellable {
    if (executor.isShutdown) return Cancellable {}
    val future = executor.schedule(task, delay, TimeUnit.MILLISECONDS)
    return Cancellable { future.cancel(false) }
  }

  override fun close() {
    executor.shutdownNow()
  }
}
