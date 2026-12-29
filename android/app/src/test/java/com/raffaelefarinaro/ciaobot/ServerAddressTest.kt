package com.raffaelefarinaro.ciaobot

import org.junit.Assert.*
import org.junit.Test

class ServerAddressTest {
    @Test fun downloadsRequireAnExplicitServerFile() {
        val origin = "https://laptop"
        val base = "$origin/api/workspace-binary?download=1&path="
        assertEquals("file.html", downloadName(origin, base + "notes%2Ffile.html"))
        for (url in listOf(base + "..", base + "x%00", base + "x&path=y", base + "x#test",
            "https://other/api/workspace-binary?download=1&path=x", "$origin/api/auth?download=1&path=x")) {
            assertNull(downloadName(origin, url))
        }
    }
    @Test fun canonicalOrigins() {
        assertEquals("https://laptop.ts.net", ServerAddress.parse(" LAPTOP.ts.net:443/ "))
        assertEquals("https://[::1]:18600", ServerAddress.parse("https://[::1]:18600"))
        assertNull(ServerAddress.parse("http://192.168.1.5:80/"))
        assertEquals(if (BuildConfig.DEBUG) "http://10.0.2.2" else null, ServerAddress.parse("http://10.0.2.2:80/"))
        assertNull(ServerAddress.parse("laptop.ts.net", scanned = true))
    }

    @Test fun rejectAmbiguousAddresses() {
        for (input in listOf("", "file:///etc", "https://user@host", "https://@host", "https://host:0",
            "https://host:65536", "https://host:", "https://host/path", "https://host?next=login",
            "https://host#login", "https://host\\@other", "https://bad host", "https://a\nb",
            "http://localhost", "http://172.32.0.1", "http://10.0.1", "http://192.168.001.1",
            "http://10.1.1.256", "http://example.com", "http://10.0.0.1.example.com")) {
            assertNull(input, ServerAddress.parse(input))
        }
    }

    @Test fun exactOriginAcrossNavigation() {
        val origin = "https://server:18600"
        assertTrue(ServerAddress.matches(origin, "$origin/chat/id?x=1#message"))
        assertTrue(ServerAddress.matches(origin, "https://SERVER:18600/"))
        for (other in listOf("https://server", "https://server:18601", "$origin@bad.com",
            "https://server.evil:18600", "http://server:18600", "file:///data", "javascript:alert(1)")) {
            assertFalse(other, ServerAddress.matches(origin, other))
        }
        for (path in listOf("//evil", "https://evil", "/\\evil", "/\n", null)) {
            assertEquals("$origin/", ServerAddress.destination(origin, path))
        }
        assertEquals("$origin/tasks?x=1", ServerAddress.destination(origin, "/tasks?x=1"))
    }
}
