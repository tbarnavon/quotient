package expo.modules.t3appupdate

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageInstaller
import android.net.ConnectivityManager
import android.os.Build
import androidx.core.content.ContextCompat
import androidx.core.content.IntentCompat
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

private const val ERR_DOWNLOAD = "ERR_APP_UPDATE_DOWNLOAD"
private const val ERR_INSTALL = "ERR_APP_UPDATE_INSTALL"
// app-updates.ts knows this code.
private const val ERR_SIGNATURE = "ERR_APP_UPDATE_SIGNATURE"
private const val OTHER_SIGNATURE = "The installed app has another signature. Uninstall it, then install the new version by hand"

class T3AppUpdateModule : Module() {
  private val context: Context
    get() = appContext.reactContext?.applicationContext ?: throw CodedException(ERR_INSTALL, "The app is not ready", null)
  private val apk get() = File(context.cacheDir, "app-update/update.apk")
  // The download Android refused for its signature. Offering it again can only fail again.
  private val preferences get() = context.getSharedPreferences("t3-app-update", Context.MODE_PRIVATE)

  override fun definition() = ModuleDefinition {
    Name("T3AppUpdate")

    Function("canInstallSilently") {
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && context.packageManager.canRequestPackageInstalls()
    }

    Function("isNetworkMetered") {
      (context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager).isActiveNetworkMetered
    }

    AsyncFunction("download") Coroutine { url: String, size: Double, sha256: String ->
      withContext(Dispatchers.IO) { download(url, size.toLong(), sha256) }
    }

    AsyncFunction("install") { promise: Promise -> install(promise) }
  }

  private fun download(url: String, size: Long, sha256: String) {
    if (preferences.getString("refused", null) == sha256) throw CodedException(ERR_SIGNATURE, OTHER_SIGNATURE, null)
    fetch(url, size, sha256)
    // Android checks this too, but only after asking the user. Signatures are left to Android, which also knows
    // whether a new signing key is allowed to replace the installed one.
    val name = context.packageManager.getPackageArchiveInfo(apk.path, 0)?.packageName
    if (name != null && name != context.packageName) throw CodedException(ERR_DOWNLOAD, "The download is another app ($name)", null)
  }

  private fun fetch(url: String, size: Long, sha256: String) {
    val target = apk
    if (target.length() == size && hash(target) == sha256) return
    target.parentFile?.mkdirs()
    target.delete()
    val part = File(target.path + ".part")
    try {
      val connection = URL(url).openConnection() as HttpURLConnection
      connection.connectTimeout = 30_000
      connection.readTimeout = 30_000
      try {
        if (connection.responseCode != 200) throw CodedException(ERR_DOWNLOAD, "The download failed (${connection.responseCode})", null)
        connection.inputStream.use { input ->
          part.outputStream().use { output ->
            val buffer = ByteArray(64 * 1024)
            var total = 0L
            while (true) {
              val read = input.read(buffer)
              if (read < 0) break
              total += read
              if (total > size) break
              output.write(buffer, 0, read)
            }
          }
        }
      } finally {
        connection.disconnect()
      }
      if (part.length() != size || hash(part) != sha256) throw CodedException(ERR_DOWNLOAD, "The download is damaged", null)
      if (!part.renameTo(target)) throw CodedException(ERR_DOWNLOAD, "The download could not be saved", null)
    } finally {
      part.delete()
    }
  }

  private fun hash(file: File): String {
    val digest = MessageDigest.getInstance("SHA-256")
    file.inputStream().use { input ->
      val buffer = ByteArray(64 * 1024)
      while (true) {
        val read = input.read(buffer)
        if (read < 0) break
        digest.update(buffer, 0, read)
      }
    }
    return digest.digest().joinToString("") { "%02x".format(it) }
  }

  private fun install(promise: Promise) {
    val context = context
    val file = apk
    if (!file.isFile) throw CodedException(ERR_INSTALL, "There is no downloaded update", null)
    val installer = context.packageManager.packageInstaller
    // Attempts the user walked away from would otherwise pile up until Android refuses new ones.
    installer.mySessions.forEach { runCatching { installer.abandonSession(it.sessionId) } }
    val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL)
    params.setAppPackageName(context.packageName)
    params.setSize(file.length())
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
    }
    val id = installer.createSession(params)
    val action = "${context.packageName}.APP_UPDATE_STATUS.$id"
    val receiver = object : BroadcastReceiver() {
      override fun onReceive(received: Context, intent: Intent) {
        val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
        if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
          val confirm = IntentCompat.getParcelableExtra(intent, Intent.EXTRA_INTENT, Intent::class.java)
          val activity = appContext.currentActivity
          if (confirm != null && activity != null && runCatching { activity.startActivity(confirm) }.isSuccess) return
        }
        context.unregisterReceiver(this)
        if (status == PackageInstaller.STATUS_SUCCESS) return promise.resolve(null)
        runCatching { installer.abandonSession(id) }
        val detail = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE)
        // Other conflicts (a permission or provider another app holds) can be solved, so those are tried again.
        if (status == PackageInstaller.STATUS_FAILURE_CONFLICT && detail?.contains("INSTALL_FAILED_UPDATE_INCOMPATIBLE") == true) {
          preferences.edit().putString("refused", hash(file)).apply()
          return promise.reject(ERR_SIGNATURE, OTHER_SIGNATURE, null)
        }
        val message = when (status) {
          PackageInstaller.STATUS_FAILURE_ABORTED -> "The installation was cancelled"
          PackageInstaller.STATUS_FAILURE_STORAGE -> "There is not enough free space"
          else -> detail ?: "Android refused the installation"
        }
        promise.reject(ERR_INSTALL, message, null)
      }
    }
    ContextCompat.registerReceiver(context, receiver, IntentFilter(action), ContextCompat.RECEIVER_NOT_EXPORTED)
    try {
      installer.openSession(id).use { session ->
        session.openWrite("update.apk", 0, file.length()).use { output ->
          file.inputStream().use { it.copyTo(output) }
          session.fsync(output)
        }
        // Android fills in the result, so the intent must be mutable; it only reaches this app.
        val mutable = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0
        val status = PendingIntent.getBroadcast(
          context, id, Intent(action).setPackage(context.packageName), PendingIntent.FLAG_UPDATE_CURRENT or mutable,
        )
        session.commit(status.intentSender)
      }
    } catch (error: Exception) {
      context.unregisterReceiver(receiver)
      runCatching { installer.abandonSession(id) }
      throw CodedException(ERR_INSTALL, error.message, error)
    }
  }
}
