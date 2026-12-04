// The Kotlin client of exchange-rates-uy (clients/kotlin): the Android and JVM client of an exchange-rates-uy server. A
// plain JVM library (no Android dependency), so it works in an Android app, a Ktor or Spring server, or a script.
// Published from the repository's tags through JitPack (jitpack.yml at the root):
// com.github.guillecura:exchange-rates-uy:<tag>.
plugins {
    kotlin("jvm") version "2.4.21"
    kotlin("plugin.serialization") version "2.4.21"
    `java-library`
    `maven-publish`
}

group = "com.github.guillecura"
version = "2.3.2"

repositories { mavenCentral() }

kotlin { jvmToolchain(17) }

java { withSourcesJar() }

dependencies {
    api("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.11.0")
    api("org.jetbrains.kotlinx:kotlinx-serialization-json:1.11.0")
    testImplementation(kotlin("test"))
}

tasks.test {
    useJUnitPlatform()
    // The answers the JavaScript gives (scripts/atlas.ts writes them), which CurrenciesTest asks of this client.
    inputs.file("../../test/golden.json")
    // INE's IPC: the package's file, and two slices of it with the JavaScript's answers (scripts/ipc.ts), asked by IpcTest.
    inputs.file("../../test/ipc-golden.json")
    inputs.file("../../data/ipc.json")
}

publishing {
    publications {
        create<MavenPublication>("release") {
            from(components["java"])
            artifactId = "exchange-rates-uy"
        }
    }
}
