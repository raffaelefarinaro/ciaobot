package com.raffaelefarinaro.ciaobot

import java.net.URI
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/** The computer's name for private hosts, as the app and its widgets show it. */
internal fun serverLabel(origin: String): String {
    val url = origin.toHttpUrlOrNull() ?: return origin
    if (!url.host.endsWith(".ts.net") && !url.host.endsWith(".local")) return origin.substringAfter("://")
    return url.host.substringBefore('.') + origin.substringAfter(url.host)
}

object ServerAddress {
    fun parse(input: String, scanned: Boolean = false): String? {
        val raw = input.trim()
        if (raw.length !in 1..2048 || raw.any { it.isWhitespace() || it.isISOControl() }) return null
        val address = if (scanned || "://" in raw) raw else "https://$raw"
        val uri = runCatching { URI(address) }.getOrNull() ?: return null
        if (uri.host == null || uri.rawUserInfo != null || uri.rawPath !in listOf("", "/") ||
            uri.rawQuery != null || uri.rawFragment != null || uri.rawAuthority.endsWith(":")) return null
        val url = address.toHttpUrlOrNull() ?: return null
        // Only a debug emulator may reach its host fixture over plain HTTP.
        if (!url.isHttps && !(BuildConfig.DEBUG && url.host == "10.0.2.2")) return null
        return url.toString().removeSuffix("/")
    }

    fun matches(origin: String, address: String): Boolean {
        if ('\\' in address || address.any { it.isISOControl() }) return false
        val uri = runCatching { URI(address) }.getOrNull() ?: return false
        return uri.host != null && parse("${uri.scheme}://${uri.rawAuthority}", true) == origin
    }

    fun destination(origin: String, path: String?): String {
        if (path == null || !path.startsWith('/') || path.startsWith("//") ||
            !matches(origin, origin + path)) return "$origin/"
        return origin + path
    }
}
