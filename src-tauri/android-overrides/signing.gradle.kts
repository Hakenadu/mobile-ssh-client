
// ---------------------------------------------------------------------------
// Appended by CI (see .github/workflows/build.yml) to the generated
// src-tauri/gen/android/app/build.gradle.kts.
//
// Signs the release APK with a fixed key so a new build installs as an update
// over the previous one (keeping settings). CI writes the keystore to the file
// named by ANDROID_KEYSTORE_PATH (from the repository secrets
// ANDROID_KEYSTORE_BASE64 / ANDROID_KEYSTORE_PASSWORD, or a throwaway key when
// they are missing).
// ---------------------------------------------------------------------------
android {
    signingConfigs {
        create("fixedRelease") {
            val path = System.getenv("ANDROID_KEYSTORE_PATH")
                ?: error("ANDROID_KEYSTORE_PATH is not set")
            storeFile = file(path)
            storePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
            keyAlias = System.getenv("ANDROID_KEY_ALIAS") ?: "mobilessh"
            keyPassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
        }
    }
    buildTypes {
        getByName("release") {
            signingConfig = signingConfigs.getByName("fixedRelease")
        }
    }
}
