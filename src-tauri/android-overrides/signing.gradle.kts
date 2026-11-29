
// ---------------------------------------------------------------------------
// Appended by CI (see .github/workflows/build.yml) to the generated
// src-tauri/gen/android/app/build.gradle.kts.
//
// Signs the release APK with a fixed key so a new build installs as an update
// over the previous one (keeping settings). The key comes from the repository
// secrets ANDROID_KEYSTORE_BASE64 / ANDROID_KEYSTORE_PASSWORD, which CI writes
// to the file named by ANDROID_KEYSTORE_PATH. Without them, the release build
// falls back to the (per-machine) debug key so it is still installable.
// ---------------------------------------------------------------------------
android {
    signingConfigs {
        create("fixedRelease") {
            val path = System.getenv("ANDROID_KEYSTORE_PATH")
            if (!path.isNullOrBlank() && file(path).exists()) {
                storeFile = file(path)
                storePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("ANDROID_KEY_ALIAS") ?: "mobilessh"
                keyPassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
            } else {
                val debug = signingConfigs.getByName("debug")
                storeFile = debug.storeFile
                storePassword = debug.storePassword
                keyAlias = debug.keyAlias
                keyPassword = debug.keyPassword
            }
        }
    }
    buildTypes {
        getByName("release") {
            signingConfig = signingConfigs.getByName("fixedRelease")
        }
    }
}
