Compile-only stubs of the Android classes `UiHelper.java` uses, so the image builds the helper
with a JDK and D8 alone, without downloading an Android SDK. Signatures and constant values copy
`android.jar` (API 33). They are never dexed: the helper runs against the device's own framework.
The build checks them: `../build.sh --check <android.jar>` dexes the helper against these stubs
and against a real `android.jar`, and the two outputs must be byte-identical.
