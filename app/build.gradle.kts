plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.qrprint.bridge"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.qrprint.bridge"
        // Android 6.0 and newer, so most old phones can run it.
        minSdk = 23
        targetSdk = 35
        versionCode = 8
        versionName = "0.6.0"
    }

    buildTypes {
        release {
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    // QR scanner for "Scan setup QR" (Google code scanner: no camera permission, works on Android 5+).
    implementation("com.google.android.gms:play-services-code-scanner:16.1.0")
    testImplementation("junit:junit:4.13.2")
}
