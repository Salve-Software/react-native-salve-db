# Reached from C++ by name (FindClass / GetStaticMethodID / GetFieldID), which R8 cannot see.
-keep class com.salvedb.SalveDbSecureStorage { *; }
-keep class com.salvedb.SalveDbBackgroundScheduler { *; }
-keep class com.salvedb.SalveDbHttpClient { *; }
-keep class com.salvedb.http.SalveDbHttpJniResult { *; }

# JNI entry points exported by libSalveDb.so are bound by class and method name.
-keepclasseswithmembernames,includedescriptorclasses class com.salvedb.** {
  native <methods>;
}

# Tink (from androidx.security:security-crypto, kept alive by SalveDbSecureStorage) references
# compile-only annotations; without this R8 fails the app's build with "Missing class".
-dontwarn com.google.errorprone.annotations.**
