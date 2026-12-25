plugins {
    kotlin("jvm") version "2.1.21"
    kotlin("plugin.spring") version "2.1.21"
    kotlin("plugin.jpa") version "2.1.21"
    `java-library`
    `maven-publish`
}

// group/version come from gradle.properties — the ONLY place they are set.
// (A hard-coded version here once shadowed the bumped one and re-published a
// stale artifact coordinate, which GitHub Packages rejects with a 409.)

repositories {
    mavenCentral()
}

val springBootVersion = "3.4.5"
val jacksonVersion = "2.19.0"

dependencies {
    // Spring Boot autoconfigure is always needed; web + jpa are optional at compile time
    compileOnly("org.springframework.boot:spring-boot-autoconfigure:$springBootVersion")
    compileOnly("org.springframework.boot:spring-boot-starter-web:$springBootVersion")
    compileOnly("org.springframework.boot:spring-boot-starter-data-jpa:$springBootVersion")
    compileOnly("com.fasterxml.jackson.module:jackson-module-kotlin:$jacksonVersion")
    compileOnly("jakarta.persistence:jakarta.persistence-api:3.1.0")
    compileOnly("jakarta.servlet:jakarta.servlet-api:6.1.0")

    implementation(kotlin("reflect"))
    implementation("io.github.erdtman:java-json-canonicalization:1.1")
    implementation("com.aayushatharva.brotli4j:brotli4j:1.23.0")
    runtimeOnly("com.aayushatharva.brotli4j:native-linux-x86_64:1.23.0")
    runtimeOnly("com.aayushatharva.brotli4j:native-linux-aarch64:1.23.0")
    runtimeOnly("com.aayushatharva.brotli4j:native-windows-x86_64:1.23.0")
    runtimeOnly("com.aayushatharva.brotli4j:native-osx-x86_64:1.23.0")
    runtimeOnly("com.aayushatharva.brotli4j:native-osx-aarch64:1.23.0")

    // Test
    testImplementation("org.springframework.boot:spring-boot-starter-test:$springBootVersion")
    testImplementation("org.springframework.boot:spring-boot-starter-web:$springBootVersion")
    testImplementation("org.springframework.boot:spring-boot-starter-data-jpa:$springBootVersion")
    testImplementation("com.h2database:h2:2.3.232")
    testRuntimeOnly("org.postgresql:postgresql:42.7.14")
    testImplementation("com.fasterxml.jackson.module:jackson-module-kotlin:$jacksonVersion")
}

kotlin {
    jvmToolchain(17)
}

tasks.test {
    useJUnitPlatform { excludeTags("browser-interop") }
}

tasks.register<Test>("browserInteropTest") {
    description = "Install a Spring snapshot in Chromium and replay the persisted tail."
    group = LifecycleBasePlugin.VERIFICATION_GROUP
    testClassesDirs = sourceSets.test.get().output.classesDirs
    classpath = sourceSets.test.get().runtimeClasspath
    useJUnitPlatform { includeTags("browser-interop") }
    testLogging { exceptionFormat = org.gradle.api.tasks.testing.logging.TestExceptionFormat.FULL }
    val repositoryRoot = projectDir.resolve("../..").canonicalFile
    systemProperty("maayo.repository.root", repositoryRoot.path)
    outputs.upToDateWhen { false }
    doFirst {
        check(listOf("packages/client/dist/index.js", "packages/protocol/dist/index.js").all {
            repositoryRoot.resolve(it).isFile
        }) { "Run pnpm build:client from the repository root before browserInteropTest." }
    }
}

publishing {
    repositories {
        maven {
            name = "GitHubPackages"
            url = uri("https://maven.pkg.github.com/elroykanye/maayo")
            credentials {
                username = System.getenv("GITHUB_ACTOR")
                password = System.getenv("GITHUB_TOKEN")
            }
        }
    }
    publications {
        create<MavenPublication>("maven") {
            from(components["java"])
            pom {
                name.set("maayo-spring")
                description.set("Spring Boot autoconfiguration for the Maayo offline sync protocol")
                licenses {
                    license {
                        name.set("MIT")
                    }
                }
            }
        }
    }
}
