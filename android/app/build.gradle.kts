import org.jetbrains.kotlin.gradle.dsl.JvmTarget
import org.jetbrains.kotlin.gradle.tasks.KotlinCompile

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "io.github.akaagiao1.confgen"
    compileSdk = 36

    defaultConfig {
        applicationId = "io.github.akaagiao1.confgen"
        minSdk = 24
        targetSdk = 36
        versionCode = 1
        versionName = "0.1.0-android.1"
        // The embedded sing-box core (libbox.aar) is built for arm64 only in v1.
        ndk {
            abiFilters += "arm64-v8a"
        }
    }

    buildTypes {
        debug {
            // Debug signing: directly installable test builds from CI.
            isMinifyEnabled = false
        }
        release {
            isMinifyEnabled = false
        }
    }

    buildFeatures {
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
    }
}

tasks.withType<KotlinCompile>().configureEach {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    // sing-box core, built by CI from SagerNet/sing-box v1.15.0-beta.6
    // (make lib_android TARGET=android/arm64) and dropped into app/libs/.
    implementation(files("libs/libbox.aar"))
}
