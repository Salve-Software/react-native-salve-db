package com.salvedb

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

// R8 can't see the classes C++ resolves by name, so consumer-rules.pro has to follow them by hand.
class ConsumerRulesTest {
  private val moduleDir = File(System.getProperty("user.dir")!!)
  private val rules = File(moduleDir, "consumer-rules.pro").readText()

  @Test
  fun `every class resolved by name from C++ has a keep rule`() {
    val lookup = Regex("""resolveGlobalClass\(\s*env\s*,\s*"(com/salvedb/[^"]+)"""")
    val resolved = File(moduleDir, "src/main/cpp").walkTopDown()
      .filter { it.extension == "cpp" }
      .flatMap { source -> lookup.findAll(source.readText()).map { it.groupValues[1].replace('/', '.') } }
      .toSortedSet()

    // Fails if the lookups move away from resolveGlobalClass and the pattern above stops matching.
    assertTrue("SalveDbHttpClient lookup not found in src/main/cpp", resolved.contains("com.salvedb.SalveDbHttpClient"))

    val missing = resolved.filterNot { rules.contains("-keep class $it { *; }") }
    assertEquals("classes resolved by name in C++ without a keep rule", emptyList<String>(), missing)
  }

  @Test
  fun `native methods keep their names`() {
    assertTrue(Regex("""-keepclasseswithmembernames\S*\s+class\s+com\.salvedb\.\*\*\s*\{\s*native <methods>;\s*\}""").containsMatchIn(rules))
  }

  @Test
  fun `the rules file is applied by the library and published with the package`() {
    val buildGradle = File(moduleDir, "build.gradle").readText()
    assertTrue(buildGradle.contains("""consumerProguardFiles "consumer-rules.pro""""))

    val packageJson = File(moduleDir, "../package.json").readText()
    assertTrue(packageJson.contains(""""android/consumer-rules.pro""""))
  }
}
