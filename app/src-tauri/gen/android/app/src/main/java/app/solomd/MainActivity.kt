package app.solomd

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.provider.DocumentsContract
import android.util.Base64
import androidx.activity.enableEdgeToEdge
import com.android.billingclient.api.AcknowledgePurchaseParams
import com.android.billingclient.api.BillingClient
import com.android.billingclient.api.BillingClientStateListener
import com.android.billingclient.api.BillingFlowParams
import com.android.billingclient.api.BillingResult
import com.android.billingclient.api.ConsumeParams
import com.android.billingclient.api.PendingPurchasesParams
import com.android.billingclient.api.ProductDetails
import com.android.billingclient.api.Purchase
import com.android.billingclient.api.PurchasesUpdatedListener
import com.android.billingclient.api.QueryProductDetailsParams
import com.android.billingclient.api.QueryPurchasesParams
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicReference

/**
 * #148 (Magic OS follow-up) — Storage Access Framework (SAF) folder access.
 *
 * MANAGE_EXTERNAL_STORAGE grants nothing on some OEM ROMs (Honor/Huawei Magic
 * OS): `Environment.isExternalStorageManager()` returns true but `std::fs` on
 * `/storage/emulated/0` still hits EACCES, and a restart doesn't help. SAF is
 * the Google-sanctioned mechanism that works everywhere without any special
 * permission: the user picks a folder in the system dialog, we take a
 * *persistable* URI permission, and read/write via ContentResolver.
 *
 * SAF's `ACTION_OPEN_DOCUMENT_TREE` result only arrives in `onActivityResult`,
 * which must live in the Activity — so the bridge is here. The heavier
 * ContentResolver/cursor/stream work also lives here (clean Kotlin) and is
 * exposed as @JvmStatic string-in/string-out methods that committed Rust calls
 * via JNI (see saf_android.rs). The app Kotlin tree is gitignored; this file is
 * force-committed, same as the tracked AndroidManifest.xml.
 *
 * Document model: a SAF "tree URI" authorizes a folder subtree. Every file/dir
 * inside is addressed by (treeUri, documentId). We keep treeUri constant and
 * pass documentIds to navigate. All data methods return a JSON envelope
 * {"ok":true,...} / {"ok":false,"e":"msg"} so Rust never has to juggle Java
 * exceptions.
 */
class MainActivity : TauriActivity() {
  companion object {
    const val REQ_PICK_TREE = 0x5AF0
    const val REQ_CREATE_DOC = 0x5AF1
    private const val DIR_MIME = DocumentsContract.Document.MIME_TYPE_DIR
    private const val IAP_PREFS = "solomd_iap"
    private const val IAP_PREFS_KEY = "purchased_ids"

    @JvmStatic
    @Volatile
    private var instance: MainActivity? = null

    // Set by onActivityResult, drained by pollPicked(): null = no result yet,
    // "" = cancelled, "content://…" = granted tree URI.
    @JvmStatic
    private val pickedTreeUri = AtomicReference<String?>(null)

    // Completed by onActivityResult for REQ_CREATE_DOC (or "" on cancel/destroy).
    @JvmStatic
    private val pendingCreateDoc =
      AtomicReference<java.util.concurrent.CompletableFuture<String>?>(null)

    // Google Play Billing state for Tip Jar + Supporter Badge
    private var billingClient: BillingClient? = null
    private val productCache = ConcurrentHashMap<String, ProductDetails>()
    private val iapProductsPoll = AtomicReference<String>("")
    private val iapPurchasePoll = AtomicReference<String>("")
    private val iapRestorePoll = AtomicReference<String>("")

    private val purchasesListener = PurchasesUpdatedListener { result, purchases ->
      when (result.responseCode) {
        BillingClient.BillingResponseCode.OK -> {
          if (!purchases.isNullOrEmpty()) {
            for (p in purchases) {
              handlePlayPurchase(p)
            }
          } else {
            iapPurchasePoll.set(JSONObject().put("status", "cancelled").toString())
          }
        }
        BillingClient.BillingResponseCode.USER_CANCELED -> {
          iapPurchasePoll.set(JSONObject().put("status", "cancelled").toString())
        }
        else -> {
          iapPurchasePoll.set(
            JSONObject()
              .put("error", result.debugMessage.ifEmpty { "Google Play Billing error (${result.responseCode})" })
              .toString()
          )
        }
      }
    }

    private fun handlePlayPurchase(purchase: Purchase) {
      if (purchase.purchaseState != Purchase.PurchaseState.PURCHASED) return
      for (pid in purchase.products) {
        recordPurchasedId(pid)
      }
      val client = billingClient
      if (client != null && client.isReady) {
        // Consume so the user can tip again if they wish, while our prefs +
        // supporter badge stay permanently unlocked.
        val consumeParams = ConsumeParams.newBuilder()
          .setPurchaseToken(purchase.purchaseToken)
          .build()
        client.consumeAsync(consumeParams) { _, _ -> }
        if (!purchase.isAcknowledged) {
          val ackParams = AcknowledgePurchaseParams.newBuilder()
            .setPurchaseToken(purchase.purchaseToken)
            .build()
          client.acknowledgePurchase(ackParams) { _ -> }
        }
      }
      iapPurchasePoll.set(JSONObject().put("status", "purchased").toString())
    }

    private fun withBilling(onReady: (BillingClient) -> Unit, onFail: (String) -> Unit) {
      val act = instance
      if (act == null) {
        onFail("Activity unavailable")
        return
      }
      val existing = billingClient
      if (existing != null && existing.isReady) {
        onReady(existing)
        return
      }
      val client = BillingClient.newBuilder(act.applicationContext)
        .setListener(purchasesListener)
        .enablePendingPurchases(
          PendingPurchasesParams.newBuilder().enableOneTimeProducts().build()
        )
        .build()
      billingClient = client
      client.startConnection(object : BillingClientStateListener {
        override fun onBillingSetupFinished(result: BillingResult) {
          if (result.responseCode == BillingClient.BillingResponseCode.OK) {
            onReady(client)
          } else {
            onFail(result.debugMessage.ifEmpty { "Play Billing unavailable (${result.responseCode})" })
          }
        }
        override fun onBillingServiceDisconnected() {}
      })
    }

    private fun recordPurchasedId(productId: String) {
      val act = instance ?: return
      val prefs = act.getSharedPreferences(IAP_PREFS, Context.MODE_PRIVATE)
      val set = prefs.getStringSet(IAP_PREFS_KEY, emptySet())?.toMutableSet() ?: mutableSetOf()
      set.add(productId)
      prefs.edit().putStringSet(IAP_PREFS_KEY, set).apply()
    }

    @JvmStatic
    fun iapGetPurchased(): String {
      val act = instance ?: return "[]"
      val prefs = act.getSharedPreferences(IAP_PREFS, Context.MODE_PRIVATE)
      val set = prefs.getStringSet(IAP_PREFS_KEY, emptySet()) ?: emptySet()
      val arr = JSONArray()
      set.forEach { arr.put(it) }
      return arr.toString()
    }

    @JvmStatic
    fun iapStartFetchProducts(idsJson: String): String {
      iapProductsPoll.set("")
      val ids = try {
        val ja = JSONArray(idsJson)
        (0 until ja.length()).map { ja.getString(it) }
      } catch (_: Exception) {
        listOf("app.solomd.tip.coffee", "app.solomd.tip.meal", "app.solomd.tip.feast")
      }
      withBilling(
        onReady = { client ->
          val productList = ids.map { id ->
            QueryProductDetailsParams.Product.newBuilder()
              .setProductId(id)
              .setProductType(BillingClient.ProductType.INAPP)
              .build()
          }
          val params = QueryProductDetailsParams.newBuilder()
            .setProductList(productList)
            .build()
          client.queryProductDetailsAsync(params) { _, detailsResult ->
            val out = JSONArray()
            for (d in detailsResult.productDetailsList) {
              productCache[d.productId] = d
              val price = d.oneTimePurchaseOfferDetails?.formattedPrice ?: ""
              out.put(
                JSONObject().apply {
                  put("productId", d.productId)
                  put("title", d.name)
                  put("description", d.description)
                  put("formattedPrice", price)
                }
              )
            }
            iapProductsPoll.set(out.toString())
          }
        },
        onFail = { _ -> iapProductsPoll.set("[]") }
      )
      return "ok"
    }

    @JvmStatic
    fun iapPollProducts(): String = iapProductsPoll.getAndSet("")

    @JvmStatic
    fun iapStartPurchase(productId: String): String {
      iapPurchasePoll.set("")
      val act = instance ?: return "no_activity"
      withBilling(
        onReady = { client ->
          val launchWith = { details: ProductDetails ->
            act.runOnUiThread {
              val productParams = BillingFlowParams.ProductDetailsParams.newBuilder()
                .setProductDetails(details)
                .build()
              val flowParams = BillingFlowParams.newBuilder()
                .setProductDetailsParamsList(listOf(productParams))
                .build()
              val res = client.launchBillingFlow(act, flowParams)
              if (res.responseCode != BillingClient.BillingResponseCode.OK) {
                iapPurchasePoll.set(
                  JSONObject()
                    .put("error", res.debugMessage.ifEmpty { "Failed to launch billing flow" })
                    .toString()
                )
              }
            }
          }
          val cached = productCache[productId]
          if (cached != null) {
            launchWith(cached)
          } else {
            val qParams = QueryProductDetailsParams.newBuilder()
              .setProductList(
                listOf(
                  QueryProductDetailsParams.Product.newBuilder()
                    .setProductId(productId)
                    .setProductType(BillingClient.ProductType.INAPP)
                    .build()
                )
              )
              .build()
            client.queryProductDetailsAsync(qParams) { _, detailsResult ->
              val found = detailsResult.productDetailsList.firstOrNull()
              if (found != null) {
                productCache[found.productId] = found
                launchWith(found)
              } else {
                iapPurchasePoll.set(
                  JSONObject()
                    .put("error", "Product '$productId' not found in Google Play Console.")
                    .toString()
                )
              }
            }
          }
        },
        onFail = { msg ->
          iapPurchasePoll.set(JSONObject().put("error", msg).toString())
        }
      )
      return "ok"
    }

    @JvmStatic
    fun iapPollPurchase(): String = iapPurchasePoll.getAndSet("")

    @JvmStatic
    fun iapStartRestore(): String {
      iapRestorePoll.set("")
      withBilling(
        onReady = { client ->
          val params = QueryPurchasesParams.newBuilder()
            .setProductType(BillingClient.ProductType.INAPP)
            .build()
          client.queryPurchasesAsync(params) { _, purchases ->
            for (p in purchases) {
              if (p.purchaseState == Purchase.PurchaseState.PURCHASED) {
                for (pid in p.products) {
                  recordPurchasedId(pid)
                }
              }
            }
            iapRestorePoll.set(iapGetPurchased())
          }
        },
        onFail = { _ -> iapRestorePoll.set(iapGetPurchased()) }
      )
      return "ok"
    }

    @JvmStatic
    fun iapPollRestore(): String = iapRestorePoll.getAndSet("")

    private fun resolver() = instance?.contentResolver

    private fun primaryStorageDir(): java.io.File {
      try {
        android.os.Environment.getExternalStorageDirectory()?.takeIf { it.path.isNotEmpty() }?.let { return it }
      } catch (_: Throwable) {}
      val userId = try { android.os.Process.myUid() / 100000 } catch (_: Throwable) { 0 }
      return java.io.File("/storage/emulated/$userId")
    }

    @JvmStatic
    fun primaryExternalStoragePath(): String = primaryStorageDir().absolutePath

    private fun remapToCurrentUserStorage(rawPath: String): java.io.File {
      val literal = java.io.File(rawPath)
      val base = primaryStorageDir()
      if (base.absolutePath.trimEnd('/') != "/storage/emulated/0" && rawPath.startsWith("/storage/emulated/0/")) {
        val remapped = java.io.File(base, rawPath.removePrefix("/storage/emulated/0/").trimStart('/'))
        if (!literal.exists() || remapped.exists() || remapped.parentFile?.exists() == true) return remapped
      }
      return literal
    }

    private fun primaryFileForDocId(docId: String): java.io.File? {
      val base = primaryStorageDir()
      return when {
        docId.startsWith("primary:") -> docId.removePrefix("primary:").trimStart('/').let { if (it.isEmpty()) base else java.io.File(base, it) }
        docId.startsWith("home:") -> java.io.File(base, "Documents").let { d -> docId.removePrefix("home:").trimStart('/').let { if (it.isEmpty()) d else java.io.File(d, it) } }
        docId == "downloads" || docId.startsWith("downloads:") || docId.startsWith("downloads/") ->
          java.io.File(base, "Download").let { d -> docId.removePrefix("downloads").trimStart(':', '/').let { if (it.isEmpty()) d else java.io.File(d, it) } }
        docId.startsWith("raw:") -> docId.removePrefix("raw:").takeIf { it.isNotEmpty() }?.let { remapToCurrentUserStorage(it) }
        else -> null
      }
    }

    private fun childDocIdFor(parentDocId: String, childName: String): String = when {
      parentDocId.startsWith("primary:") -> parentDocId.removePrefix("primary:").trimStart('/').let { if (it.isEmpty()) "primary:$childName" else "primary:$it/$childName" }
      parentDocId.startsWith("home:") -> parentDocId.removePrefix("home:").trimStart('/').let { if (it.isEmpty()) "home:$childName" else "home:$it/$childName" }
      parentDocId == "downloads" || parentDocId.startsWith("downloads:") || parentDocId.startsWith("downloads/") ->
        parentDocId.removePrefix("downloads").trimStart(':', '/').let { if (it.isEmpty()) "downloads/$childName" else "downloads/$it/$childName" }
      parentDocId.startsWith("raw:") -> "raw:${parentDocId.removePrefix("raw:").trimEnd('/')}/$childName"
      else -> "$parentDocId/$childName"
    }

    /** #611 — Query whether MANAGE_EXTERNAL_STORAGE is declared in this build and granted. */
    @JvmStatic
    fun allFilesAccessStatus(): String { return try {
      val act = instance ?: return err2("no activity")
      if (android.os.Build.VERSION.SDK_INT < android.os.Build.VERSION_CODES.R) {
        return envelope {
          put("v", JSONObject().put("supported", false).put("granted", true))
        }
      }
      @Suppress("DEPRECATION")
      val pkgInfo = act.packageManager.getPackageInfo(
        act.packageName,
        android.content.pm.PackageManager.GET_PERMISSIONS
      )
      val declared = pkgInfo.requestedPermissions?.contains(
        android.Manifest.permission.MANAGE_EXTERNAL_STORAGE
      ) == true
      val granted = android.os.Environment.isExternalStorageManager()
      envelope {
        put("v", JSONObject().put("supported", declared).put("granted", granted))
      }
    } catch (e: Exception) { err(e) } }

    /** #611 — Open Android system settings to grant MANAGE_EXTERNAL_STORAGE for this app. */
    @JvmStatic
    fun requestAllFilesAccess(): String { return try {
      val act = instance ?: return err2("no activity")
      if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.R) {
        act.runOnUiThread {
          try {
            val intent = Intent(
              android.provider.Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
              Uri.parse("package:${act.packageName}")
            )
            act.startActivity(intent)
          } catch (_: Exception) {
            try {
              act.startActivity(Intent(android.provider.Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION))
            } catch (_: Exception) {
            }
          }
        }
      }
      envelope { put("v", true) }
    } catch (e: Exception) { err(e) } }

    /** Launch the system folder picker. Clears any stale result first. */
    @JvmStatic
    fun launchFolderPicker() {
      val act = instance ?: return
      pickedTreeUri.set(null)
      act.runOnUiThread {
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
          addFlags(
            Intent.FLAG_GRANT_READ_URI_PERMISSION or
              Intent.FLAG_GRANT_WRITE_URI_PERMISSION or
              Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION or
              Intent.FLAG_GRANT_PREFIX_URI_PERMISSION
          )
          if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.O) {
            try {
              val initial = DocumentsContract.buildDocumentUri(
                "com.android.externalstorage.documents",
                "primary:Documents"
              )
              putExtra(DocumentsContract.EXTRA_INITIAL_URI, initial)
            } catch (_: Throwable) {
            }
          }
        }
        try {
          act.startActivityForResult(intent, REQ_PICK_TREE)
        } catch (e: Exception) {
          pickedTreeUri.set("") // no picker available → treat as cancel
        }
      }
    }

    /** Rust polls this after launching; returns+clears the result. */
    @JvmStatic
    fun pollPicked(): String? = pickedTreeUri.getAndSet(null)

    @JvmStatic
    fun createDocument(fileName: String, mimeType: String): String = try {
      val act = instance
      if (act == null || act.isFinishing || act.isDestroyed) err2("no activity")
      else {
        val future = java.util.concurrent.CompletableFuture<String>()
        if (!pendingCreateDoc.compareAndSet(null, future)) err2("save dialog already active")
        else {
          act.runOnUiThread {
            if (act.isFinishing || act.isDestroyed) { pendingCreateDoc.compareAndSet(future, null); future.complete(""); return@runOnUiThread }
            val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
              addCategory(Intent.CATEGORY_OPENABLE)
              putExtra(Intent.EXTRA_TITLE, fileName.ifEmpty { "Untitled.md" })
              type = mimeType.ifEmpty { "*/*" }
              addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
            }
            try { act.startActivityForResult(intent, REQ_CREATE_DOC) } catch (_: Exception) {
              pendingCreateDoc.compareAndSet(future, null); future.complete("")
            }
          }
          val uri = try { future.get(10, java.util.concurrent.TimeUnit.MINUTES) }
            catch (_: java.util.concurrent.TimeoutException) { "" }
            finally { pendingCreateDoc.compareAndSet(future, null) }
          envelope { put("v", uri) }
        }
      }
    } catch (e: Exception) { err(e) }

    /** JSON array of tree URIs we still hold a persisted grant for. */
    @JvmStatic
    fun persistedTrees(): String {
      val arr = JSONArray()
      resolver()?.persistedUriPermissions?.forEach { p ->
        if (p.isReadPermission) arr.put(p.uri.toString())
      }
      return arr.toString()
    }

    /** Root documentId for a tree URI (the folder the user picked). */
    @JvmStatic
    fun treeRootDocId(treeUri: String): String { return try {
      envelope { put("v", DocumentsContract.getTreeDocumentId(Uri.parse(treeUri))) }
    } catch (e: Exception) { err(e) } }

    /** Display name of the tree root (for the folder label in the UI). */
    @JvmStatic
    fun treeDisplayName(treeUri: String, docId: String): String { return try {
      val uri = DocumentsContract.buildDocumentUriUsingTree(Uri.parse(treeUri), docId)
      val r = resolver() ?: return err2("no resolver")
      var name = docId.substringAfterLast('/').substringAfterLast(':')
      r.query(uri, arrayOf(DocumentsContract.Document.COLUMN_DISPLAY_NAME), null, null, null)
        ?.use { c -> if (c.moveToFirst() && !c.isNull(0)) name = c.getString(0) }
      envelope { put("v", name) }
    } catch (e: Exception) { err(e) } }

    /** List child docs of (treeUri, docId). JSON: [{name,docId,isDir}]. */
    @JvmStatic
    fun list(treeUri: String, docId: String): String { return try {
      val tree = Uri.parse(treeUri)
      val children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, docId)
      val r = resolver() ?: return err2("no resolver")
      val items = JSONArray()
      val seenNames = HashSet<String>()
      r.query(
        children,
        arrayOf(
          DocumentsContract.Document.COLUMN_DOCUMENT_ID,
          DocumentsContract.Document.COLUMN_DISPLAY_NAME,
          DocumentsContract.Document.COLUMN_MIME_TYPE
        ),
        null, null, null
      )?.use { c ->
        val idIdx = c.getColumnIndex(DocumentsContract.Document.COLUMN_DOCUMENT_ID).let { if (it >= 0) it else 0 }
        val nameIdx = c.getColumnIndex(DocumentsContract.Document.COLUMN_DISPLAY_NAME).let { if (it >= 0) it else 1 }
        val mimeIdx = c.getColumnIndex(DocumentsContract.Document.COLUMN_MIME_TYPE).let { if (it >= 0) it else 2 }
        while (c.moveToNext()) {
          val cid = if (c.isNull(idIdx)) continue else c.getString(idIdx)
          val name = if (c.isNull(nameIdx)) cid.substringAfterLast('/') else c.getString(nameIdx)
          val mime = if (c.isNull(mimeIdx)) "" else c.getString(mimeIdx)
          seenNames.add(name)
          items.put(JSONObject().apply {
            put("name", name); put("docId", cid); put("isDir", mime == DIR_MIME)
          })
        }
      }
      // #608 / #611 — Fallback on OEM ROMs (ColorOS 16 / Android 16 Scoped Storage)
      // when ContentResolver hides non-media `.md` files synced by external tools.
      val dirFile = primaryFileForDocId(docId)
      if (dirFile != null && dirFile.isDirectory && dirFile.canRead()) {
        dirFile.listFiles()?.forEach { f ->
          if (!seenNames.contains(f.name)) {
            items.put(JSONObject().apply {
              put("name", f.name)
              put("docId", childDocIdFor(docId, f.name))
              put("isDir", f.isDirectory)
            })
          }
        }
      }
      envelope { put("v", items) }
    } catch (e: Exception) { err(e) } }

    /** Read a document as UTF-8 text. */
    @JvmStatic
    fun readText(treeUri: String, docId: String): String { return try {
      val uri = DocumentsContract.buildDocumentUriUsingTree(Uri.parse(treeUri), docId)
      val r = resolver() ?: return err2("no resolver")
      val fromSaf: String? = try {
        r.openInputStream(uri)?.use { it.readBytes().toString(Charsets.UTF_8) }
      } catch (_: Exception) {
        null
      }
      val text = fromSaf
        ?: primaryFileForDocId(docId)?.takeIf { it.isFile && it.canRead() }?.readText(Charsets.UTF_8)
        ?: return err2("openInputStream null")
      envelope { put("v", text) }
    } catch (e: Exception) { err(e) } }

    /** Resolve a child documentId by walking path segments from rootDocId when direct docId lookup fails. */
    private fun resolveChildDocIdBySegments(tree: Uri, startDocId: String, segments: List<String>): String? {
      val r = resolver() ?: return null
      var curDocId = startDocId
      for (seg in segments) {
        if (seg.isEmpty() || seg == ".") continue
        val children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, curDocId)
        var found: String? = null
        var ciFound: String? = null
        r.query(
          children,
          arrayOf(
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME
          ),
          null, null, null
        )?.use { c ->
          while (c.moveToNext()) {
            val cid = c.getString(0)
            val name = if (c.isNull(1)) cid.substringAfterLast('/') else c.getString(1)
            if (name == seg) {
              found = cid
              break
            } else if (ciFound == null && name.equals(seg, ignoreCase = true)) {
              ciFound = cid
            }
          }
        }
        curDocId = found ?: ciFound ?: return null
      }
      return curDocId
    }

    /** #476 — Read binary document bytes as Base64 for local images inside a SAF folder. */
    @JvmStatic
    fun readBase64(treeUri: String, docId: String): String { return try {
      val tree = Uri.parse(treeUri)
      val r = resolver() ?: return err2("no resolver")
      var bytes: ByteArray? = try {
        val uri = DocumentsContract.buildDocumentUriUsingTree(tree, docId)
        r.openInputStream(uri)?.use { it.readBytes() }
      } catch (_: Exception) {
        null
      }
      if (bytes == null) {
        val rootDocId = DocumentsContract.getTreeDocumentId(tree)
        val relPath = when {
          docId.startsWith("$rootDocId/") -> docId.removePrefix("$rootDocId/")
          docId.contains(':') && rootDocId.contains(':') &&
            docId.substringAfter(':').startsWith(rootDocId.substringAfter(':') + "/") ->
            docId.substringAfter(':').removePrefix(rootDocId.substringAfter(':') + "/")
          else -> docId.substringAfter(':')
        }
        val segments = relPath.split('/').filter { it.isNotEmpty() && it != "." }
        val resolvedDocId = resolveChildDocIdBySegments(tree, rootDocId, segments)
        if (resolvedDocId != null) {
          val uri = DocumentsContract.buildDocumentUriUsingTree(tree, resolvedDocId)
          bytes = try {
            r.openInputStream(uri)?.use { it.readBytes() }
          } catch (_: Exception) {
            null
          }
        }
      }
      if (bytes == null) {
        bytes = primaryFileForDocId(docId)?.takeIf { it.isFile && it.canRead() }?.readBytes()
      }
      val data = bytes ?: return err2("openInputStream null")
      envelope { put("v", Base64.encodeToString(data, Base64.NO_WRAP)) }
    } catch (e: Exception) { err(e) } }

    /** Overwrite a document with UTF-8 text ("wt" truncates). */
    @JvmStatic
    fun writeText(treeUri: String, docId: String, content: String): String { return try {
      val uri = DocumentsContract.buildDocumentUriUsingTree(Uri.parse(treeUri), docId)
      val r = resolver() ?: return err2("no resolver")
      val wroteSaf = try {
        val out = try {
          r.openOutputStream(uri, "wt")
        } catch (_: Exception) {
          r.openOutputStream(uri, "w")
        }
        if (out != null) {
          out.use {
            it.write(content.toByteArray(Charsets.UTF_8))
            it.flush()
          }
          true
        } else {
          false
        }
      } catch (_: Exception) {
        false
      }
      if (!wroteSaf) {
        val f = primaryFileForDocId(docId) ?: return err2("openOutputStream null")
        f.parentFile?.mkdirs()
        f.writeText(content, Charsets.UTF_8)
      }
      envelope { put("v", true) }
    } catch (e: Exception) { err(e) } }

    /** #502 — Overwrite a SAF document with binary Base64 bytes (e.g. pasted/inserted image in _assets). */
    @JvmStatic
    fun writeBase64(treeUri: String, docId: String, b64: String): String { return try {
      val uri = DocumentsContract.buildDocumentUriUsingTree(Uri.parse(treeUri), docId)
      val r = resolver() ?: return err2("no resolver")
      val bytes = Base64.decode(b64, Base64.DEFAULT)
      val wroteSaf = try {
        val stream = try {
          r.openOutputStream(uri, "wt")
        } catch (_: Exception) {
          try {
            r.openOutputStream(uri, "w")
          } catch (_: Exception) {
            r.openOutputStream(uri)
          }
        }
        if (stream != null) {
          stream.use {
            it.write(bytes)
            it.flush()
          }
          true
        } else {
          false
        }
      } catch (_: Exception) {
        false
      }
      if (!wroteSaf) {
        val f = primaryFileForDocId(docId) ?: return err2("openOutputStream null")
        f.parentFile?.mkdirs()
        f.writeBytes(bytes)
      }
      envelope { put("v", true) }
    } catch (e: Exception) { err(e) } }

    /** #502 — Read binary bytes from a standalone content:// URI (e.g. Android photo picker). */
    @JvmStatic
    fun readContentUriBase64(uriStr: String): String { return try {
      val uri = Uri.parse(uriStr)
      val r = resolver() ?: return err2("no resolver")
      val bytes = r.openInputStream(uri)?.use { it.readBytes() }
        ?: return err2("openInputStream null")
      envelope { put("v", Base64.encodeToString(bytes, Base64.NO_WRAP)) }
    } catch (e: Exception) { err(e) } }

    /** Create a new document under parentDocId; returns its documentId. */
    @JvmStatic
    fun createDoc(treeUri: String, parentDocId: String, mime: String, name: String): String { return try {
      val parent = DocumentsContract.buildDocumentUriUsingTree(Uri.parse(treeUri), parentDocId)
      val r = resolver() ?: return err2("no resolver")
      val candidateMimes = if (mime == DIR_MIME) {
        listOf(DIR_MIME)
      } else {
        listOf(mime, "text/plain", "application/octet-stream").distinct()
      }
      var created: Uri? = null
      var lastErr: Exception? = null
      for (m in candidateMimes) {
        try {
          created = DocumentsContract.createDocument(r, parent, m, name)
          if (created != null) break
        } catch (e: Exception) {
          lastErr = e
        }
      }
      if (created != null) {
        return envelope { put("v", DocumentsContract.getDocumentId(created)) }
      }
      val parentDir = primaryFileForDocId(parentDocId)
      if (parentDir != null && parentDir.isDirectory && parentDir.canWrite()) {
        val child = java.io.File(parentDir, name)
        val ok = if (mime == DIR_MIME) {
          child.exists() || child.mkdirs()
        } else {
          child.parentFile?.mkdirs()
          if (!child.exists()) child.createNewFile() else true
        }
        if (ok) {
          return envelope { put("v", childDocIdFor(parentDocId, name)) }
        }
      }
      return if (lastErr != null) err(lastErr) else err2("createDocument null")
    } catch (e: Exception) { err(e) } }

    private fun writeBytesToUserDownloadsFallback(uri: Uri, bytes: ByteArray): Boolean {
      if (uri.authority != "com.android.providers.downloads.documents") return false
      val docOrPath = try { DocumentsContract.getDocumentId(uri) } catch (_: Throwable) {
        try { Uri.decode(uri.toString().substringBefore('?').substringBefore('#')) } catch (_: Throwable) { uri.toString() }
      }
      val rawIdx = docOrPath.indexOf("raw:")
      if (rawIdx < 0) return false
      val rawPath = docOrPath.substring(rawIdx + 4).trim()
      if (!rawPath.startsWith("/")) return false
      return try {
        val basePrefix = primaryStorageDir().canonicalFile.path.trimEnd('/') + "/"
        val target = remapToCurrentUserStorage(rawPath)
        val parentCanon = target.parentFile?.canonicalFile ?: return false
        if (target.name.isEmpty() || target.name == "." || target.name == "..") return false
        val destFile = java.io.File(parentCanon, target.name)
        if (!destFile.canonicalFile.path.startsWith(basePrefix)) return false
        parentCanon.mkdirs()
        destFile.writeBytes(bytes)
        true
      } catch (_: Throwable) { false }
    }

    /** Write Base64-encoded bytes to a standalone content:// URI (e.g. from ACTION_CREATE_DOCUMENT). */
    @JvmStatic
    fun writeContentUriBase64(uriStr: String, b64: String): String { return try {
      val uri = Uri.parse(uriStr)
      val r = resolver() ?: return err2("no resolver")
      val bytes = Base64.decode(b64, Base64.DEFAULT)
      try {
        val stream = try {
          r.openOutputStream(uri, "wt")
        } catch (_: Exception) {
          try {
            r.openOutputStream(uri, "w")
          } catch (_: Exception) {
            r.openOutputStream(uri)
          }
        }
        stream?.use {
          it.write(bytes)
          it.flush()
        } ?: return err2("openOutputStream null")
        envelope { put("v", true) }
      } catch (se: SecurityException) {
        if (writeBytesToUserDownloadsFallback(uri, bytes)) {
          envelope { put("v", true) }
        } else {
          err(se)
        }
      }
    } catch (e: Exception) { err(e) } }

    @JvmStatic
    private val printFinished = java.util.concurrent.atomic.AtomicBoolean(false)

    private fun findWebView(view: android.view.View?): android.webkit.WebView? {
      if (view is android.webkit.WebView) return view
      if (view is android.view.ViewGroup) {
        for (i in 0 until view.childCount) {
          val found = findWebView(view.getChildAt(i))
          if (found != null) return found
        }
      }
      return null
    }

    /** Trigger Android's native Print / Save-as-PDF dialog for the active WebView. */
    @JvmStatic
    fun printWebView(jobName: String): String {
      val act = instance ?: return err2("no activity")
      printFinished.set(false)
      val errRef = AtomicReference<String?>(null)
      val latch = java.util.concurrent.CountDownLatch(1)
      act.runOnUiThread {
        try {
          val wv = findWebView(act.window?.decorView)
          if (wv == null) {
            errRef.set("no WebView found")
            latch.countDown()
            return@runOnUiThread
          }
          val pm = act.getSystemService(Context.PRINT_SERVICE) as? android.print.PrintManager
          if (pm == null) {
            errRef.set("PrintManager unavailable")
            latch.countDown()
            return@runOnUiThread
          }
          val safeName = jobName.ifEmpty { "SoloMD" }
          val delegate = wv.createPrintDocumentAdapter(safeName)
          val wrapper = object : android.print.PrintDocumentAdapter() {
            override fun onStart() {
              delegate.onStart()
            }
            override fun onLayout(
              oldAttributes: android.print.PrintAttributes?,
              newAttributes: android.print.PrintAttributes?,
              cancellationSignal: android.os.CancellationSignal?,
              callback: LayoutResultCallback?,
              extras: Bundle?
            ) {
              delegate.onLayout(oldAttributes, newAttributes, cancellationSignal, callback, extras)
            }
            override fun onWrite(
              pages: Array<out android.print.PageRange>?,
              destination: android.os.ParcelFileDescriptor?,
              cancellationSignal: android.os.CancellationSignal?,
              callback: WriteResultCallback?
            ) {
              delegate.onWrite(pages, destination, cancellationSignal, callback)
            }
            override fun onFinish() {
              try {
                delegate.onFinish()
              } finally {
                printFinished.set(true)
              }
            }
          }
          pm.print(safeName, wrapper, android.print.PrintAttributes.Builder().build())
          latch.countDown()
        } catch (e: Exception) {
          errRef.set(e.message ?: e.toString())
          latch.countDown()
        }
      }
      latch.await(5, java.util.concurrent.TimeUnit.SECONDS)
      val errMsg = errRef.get()
      if (errMsg != null) return err2(errMsg)
      return envelope { put("v", true) }
    }

    @JvmStatic
    fun pollPrintFinished(): String = if (printFinished.getAndSet(false)) "1" else "0"

    /** #994 — Rename a document (file or directory) and return its new documentId. */
    @JvmStatic
    fun renameDoc(treeUri: String, docId: String, newName: String): String { return try {
      val uri = DocumentsContract.buildDocumentUriUsingTree(Uri.parse(treeUri), docId)
      val r = resolver() ?: return err2("no resolver")
      val renamed = DocumentsContract.renameDocument(r, uri, newName)
        ?: return err2("renameDocument returned null")
      envelope { put("v", DocumentsContract.getDocumentId(renamed)) }
    } catch (e: Exception) { err(e) } }

    /** Delete a document (file or empty dir). */
    @JvmStatic
    fun deleteDoc(treeUri: String, docId: String): String { return try {
      val uri = DocumentsContract.buildDocumentUriUsingTree(Uri.parse(treeUri), docId)
      val r = resolver() ?: return err2("no resolver")
      val safDeleted = try {
        DocumentsContract.deleteDocument(r, uri)
      } catch (_: Exception) {
        false
      }
      val ok = safDeleted || (primaryFileForDocId(docId)?.deleteRecursively() == true)
      envelope { put("v", ok) }
    } catch (e: Exception) { err(e) } }

    private inline fun envelope(fill: JSONObject.() -> Unit): String =
      JSONObject().apply { put("ok", true); fill() }.toString()

    private fun err(e: Exception): String =
      JSONObject().apply { put("ok", false); put("e", e.message ?: e.toString()) }.toString()

    private fun err2(msg: String): String =
      JSONObject().apply { put("ok", false); put("e", msg) }.toString()
  }

  private var retriedInitialLoad = false

  override fun onCreate(savedInstanceState: Bundle?) {
    instance = this
    // Ensure $HOME points to the app's private files directory so Rust crates
    // (github_sync, cloud_folder, ai_keystore, cost_meter) never fail with
    // "no HOME directory" on Android.
    try {
      android.system.Os.setenv("HOME", filesDir.absolutePath, false)
    } catch (_: Throwable) {
    }
    // Guarantee ProcessLifecycleOwner is initialized before WryActivity.onCreate
    // registers WryLifecycleObserver (fixes blank screen when OEM ROMs delay
    // ContentProvider / AppStartup initialization).
    try {
      androidx.startup.AppInitializer.getInstance(applicationContext)
        .initializeComponent(androidx.lifecycle.ProcessLifecycleInitializer::class.java)
    } catch (_: Throwable) {
    }
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
  }

  override fun onResume() {
    super.onResume()
    runOnUiThread {
      try {
        findWebView(window?.decorView)?.evaluateJavascript(
          "window.dispatchEvent(new Event('solomd:android-storage-resume'))",
          null
        )
      } catch (_: Throwable) {
      }
    }
  }

  override fun onWebViewCreate(webView: android.webkit.WebView) {
    super.onWebViewCreate(webView)
    // Work around wry's CreateWebView race on Android 16 / ColorOS 16 where
    // loadUrlMainThread("http://tauri.localhost/") is posted to an unattached
    // WebView before setWebViewClient and setContentView are wired up.
    val handler = android.os.Handler(android.os.Looper.getMainLooper())
    handler.postDelayed({
      try {
        val currentUrl = webView.url
        if (currentUrl.isNullOrEmpty() || currentUrl == "about:blank") {
          webView.loadUrl("http://tauri.localhost/")
        }
      } catch (_: Throwable) {
      }
    }, 150)
    handler.postDelayed({
      try {
        if (retriedInitialLoad) return@postDelayed
        val currentUrl = webView.url
        if (currentUrl.isNullOrEmpty() || currentUrl == "about:blank") {
          retriedInitialLoad = true
          webView.loadUrl("http://tauri.localhost/")
          return@postDelayed
        }
        webView.evaluateJavascript(
          "(function(){var r=document.getElementById('app');return (r&&r.childElementCount>0)||document.readyState==='loading'?'ok':'empty';})()"
        ) { res ->
          if (!retriedInitialLoad && res == "\"empty\"") {
            retriedInitialLoad = true
            webView.loadUrl("http://tauri.localhost/")
          }
        }
      } catch (_: Throwable) {
      }
    }, 1200)
  }

  override fun onDestroy() {
    val finishingPermanently = !isChangingConfigurations
    if (finishingPermanently) {
      pendingCreateDoc.getAndSet(null)?.complete("")
    }
    if (instance === this) {
      billingClient?.endConnection()
      billingClient = null
      instance = null
    }
    super.onDestroy()
    // WryLifecycleObserver.onCreate only fires once per OS process, while
    // WryActivity.onDestroy tears down the tao Window permanently. If Android
    // keeps the cached process alive after Activity destruction, relaunching
    // MainActivity would otherwise open a blank window with no WebView.
    if (finishingPermanently) {
      android.os.Process.killProcess(android.os.Process.myPid())
    }
  }

  @Deprecated("Deprecated in Java")
  override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
    super.onActivityResult(requestCode, resultCode, data)
    if (requestCode == REQ_CREATE_DOC) {
      val uri: Uri? = data?.data
      val future = pendingCreateDoc.getAndSet(null)
      if (resultCode == RESULT_OK && uri != null) {
        val rw = Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION
        val flags = ((data?.flags ?: 0) and rw).let { if (it != 0) it else rw }
        for (f in intArrayOf(flags, Intent.FLAG_GRANT_WRITE_URI_PERMISSION, Intent.FLAG_GRANT_READ_URI_PERMISSION)) {
          try { contentResolver.takePersistableUriPermission(uri, f); break } catch (_: SecurityException) {}
        }
        future?.complete(uri.toString())
      } else future?.complete("")
      return
    }
    if (requestCode != REQ_PICK_TREE) return
    val uri: Uri? = data?.data
    if (resultCode == RESULT_OK && uri != null) {
      val rwFlags = Intent.FLAG_GRANT_READ_URI_PERMISSION or
        Intent.FLAG_GRANT_WRITE_URI_PERMISSION
      val grantedFlags = (data.flags and rwFlags).let { if (it != 0) it else rwFlags }
      try {
        contentResolver.takePersistableUriPermission(uri, grantedFlags)
      } catch (_: SecurityException) {
        try {
          contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
        } catch (_: SecurityException) {
        }
      }
      pickedTreeUri.set(uri.toString())
    } else {
      pickedTreeUri.set("")
    }
    // #608 — Notify WebView immediately: on Android 16 / ColorOS 16 the SAF
    // picker runs as a translucent overlay without firing `visibilitychange`.
    runOnUiThread {
      try {
        findWebView(window?.decorView)?.evaluateJavascript(
          "window.dispatchEvent(new Event('solomd:saf-pick-ready'))",
          null
        )
      } catch (_: Throwable) {
      }
    }
  }
}
