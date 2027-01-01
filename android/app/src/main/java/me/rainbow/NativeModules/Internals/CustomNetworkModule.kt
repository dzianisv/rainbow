package me.rainbow.NativeModules.Internals

import com.facebook.react.modules.network.OkHttpClientFactory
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
 * This stub provides the public equivalent: a plain default OkHttpClient,
 * which is exactly what React Native's own default factory builds. Any
 * custom behaviour of upstream's private module (internal endpoints,
 * headers, pinning) is NOT included in fork builds.
 */
class CustomNetworkModule : OkHttpClientFactory {
    override fun createNewNetworkModuleClient(): OkHttpClient {
        return OkHttpClient.Builder().build()
    }
}
