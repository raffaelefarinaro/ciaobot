// AGP compiles Kotlin itself. This sets the compiler version it uses.
buildscript {
    dependencies { classpath("org.jetbrains.kotlin:kotlin-gradle-plugin:2.5.0") }
}

plugins {
    id("com.android.application") version "9.5.3"
    id("org.jetbrains.kotlin.plugin.compose") version "2.5.0"
}

val toby = layout.buildDirectory.dir("generated/toby")
val tobyAssets = tasks.register<Exec>("tobyAssets") {
    val script = rootProject.file("scripts/phonon-assets.sh")
    inputs.files(script, rootProject.file("../mac/Phonon/LICENSE-voices"))
    val assets = toby.get().dir("assets").asFile
    outputs.dir(assets)
    commandLine("sh", script, assets)
}
val tobyNative = tasks.register<Exec>("tobyNative") {
    val source = rootProject.file("phonon")
    inputs.files(fileTree(source) { exclude("target/**", "build/**") }, rootProject.file("../mac/Phonon/src/lib.rs"))
    val libs = toby.get().dir("jniLibs").asFile
    outputs.dir(libs)
    commandLine("bash", source.resolve("build.sh"), libs)
}
val tobyNotices = tasks.register<Exec>("tobyNotices") {
    dependsOn(tobyNative)
    val script = rootProject.file("scripts/phonon-notices.py")
    inputs.files(script, rootProject.file("../mac/scripts/rust_notices.py"),
        rootProject.file("phonon/Cargo.lock"), rootProject.file("phonon/Cargo.toml"))
    val notices = toby.get().dir("notices").asFile
    outputs.dir(notices)
    commandLine("rustup", "run", "1.90.0", "python3", "-IB", script, notices)
}
val sherpa = layout.buildDirectory.dir("generated/sherpa")
val sherpaRuntime = tasks.register<Exec>("sherpaRuntime") {
    val script = rootProject.file("scripts/sherpa.py")
    inputs.file(script)
    outputs.dir(sherpa)
    commandLine("python3", script, sherpa.get().asFile)
}
tasks.named("preBuild") { dependsOn(tobyAssets, tobyNotices, sherpaRuntime) }

android {
    namespace = "com.raffaelefarinaro.ciaobot"
    compileSdk { version = release(37) { minorApiLevel = 1 } }
    sourceSets["main"].apply {
        // Native translations, shared with the Mac and iOS apps (`Language.kt`).
        // `preBuild` fills the generated folders.
        assets.directories += listOf("../../mac/Localization",
            toby.get().dir("assets").toString(), toby.get().dir("notices").toString())
        jniLibs.directories += listOf(toby.get().dir("jniLibs").toString(), sherpa.get().dir("jni").toString())
    }
    defaultConfig {
        applicationId = namespace
        minSdk = 28
        targetSdk = 36
        versionCode = 7
        versionName = "0.2.0"
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }
    buildFeatures {
        compose = true
        buildConfig = true
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

// The unit tests also run against the release variant, which AGP leaves out by default.
androidComponents {
    beforeVariants(selector().withBuildType("release")) {
        it.hostTests.getValue(com.android.build.api.variant.HostTestBuilder.UNIT_TEST_TYPE).enable = true
    }
}

kotlin { compilerOptions { jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17) } }

dependencies {
    implementation(files(sherpa.map { it.file("classes.jar") }).builtBy(sherpaRuntime))
    implementation(platform("androidx.compose:compose-bom:2026.12.00"))
    implementation("androidx.compose.material3:material3")
    implementation("androidx.activity:activity-compose:1.13.1")
    implementation("androidx.webkit:webkit:1.14.0")
    implementation("com.carrotsearch:langid-java:1.0.0")
    implementation("androidx.work:work-runtime-ktx:2.10.1")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("com.journeyapps:zxing-android-embedded:4.3.0")
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20250517")
    androidTestImplementation(platform("androidx.compose:compose-bom:2026.12.00"))
    androidTestImplementation("androidx.compose.ui:ui-test-junit4")
    androidTestImplementation("androidx.test:runner:1.6.2")
    androidTestImplementation("androidx.test.ext:junit:1.2.1")
}
