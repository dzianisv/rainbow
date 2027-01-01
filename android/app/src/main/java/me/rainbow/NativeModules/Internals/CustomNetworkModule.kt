package me.rainbow.NativeModules.Internals

import com.facebook.react.modules.network.OkHttpClientFactory
import com.facebook.react.modules.network.OkHttpClientProvider
import okhttp3.OkHttpClient

/**
 * Fork stub for Rainbow's private CustomNetworkModule.
 *
 * Upstream's MainActivity references this class, but the class itself is not
 * part of the public rainbow-me/rainbow repo — it is injected in upstream CI
 * from Rainbow's private repos (same pattern as .env / google-services.json).
 * Without it, :app:compile*Kotlin fails with
 * "Unresolved reference 'CustomNetworkModule'".
 *
 * v1 of this stub returned `OkHttpClient.Builder().build()`. That CRASHED
 * THE APP ON STARTUP (release v2.0.53-ledger-usb.6, reproduced in the
 * emulator smoke workflow, run 53112010835):
 *
 *   FATAL EXCEPTION: create_react_context
 *   Process: me.rainbow
 *   java.lang.ClassCastException: okhttp3.CookieJar$Companion$NoCookies
 *     cannot be cast to com.facebook.react.modules.network.CookieJarContainer
 *       at com.RNFetchBlob.RNFetchBlob.<init>(RNFetchBlob.java:57)
 *
 * A plain OkHttpClient's cookieJar is the raw CookieJar.NO_COOKIES singleton,
 * but RN modules (RNFetchBlob, RN's own NetworkingModule) require the client
 * to carry RN's CookieJarContainer. React Native's own default factory
 * (OkHttpClientProvider.createClientBuilder, RN 0.81.6) builds the client
 * with zero connect/read/write timeouts and a ReactCookieJarContainer.
 *
 * So this stub now delegates to that exact default builder: the resulting
 * client is byte-for-byte the one RN would build if no factory were set at
 * all. Any custom behaviour of upstream's private module (internal
 * endpoints, headers, pinning) is NOT included in fork builds.
 */
class CustomNetworkModule : OkHttpClientFactory {
    override fun createNewNetworkModuleClient(): OkHttpClient {
        return OkHttpClientProvider.createClientBuilder().build()
    }
}
