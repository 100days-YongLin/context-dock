"""Compile against the Android SDK, then run isolated filesystem tests on a host JVM."""
import os
import subprocess
import tempfile
from pathlib import Path

here = Path(__file__).resolve().parent
src = here.parents[1] / "android/app/src/main/java/app/mindflow/mobile/PreviewCache.java"
sdk = Path(os.environ.get("ANDROID_HOME") or os.environ.get("ANDROID_SDK_ROOT") or Path.home() / "Library/Android/sdk")
jar = sdk / "platforms/android-35/android.jar"
if not jar.is_file():
    raise SystemExit("Set ANDROID_HOME to an SDK with platform android-35")
with tempfile.TemporaryDirectory(prefix="preview-cache-") as temp:
    root = Path(temp)
    subprocess.run(["javac", "-cp", jar, "-d", root, src], check=True)
    # No Android runtime or device. Supply only the platform calls used by this class.
    (root / "Context.java").write_text("""package android.content;
public class Context {
    private final java.io.File dir;
    public Context(java.io.File dir) { this.dir=dir; }
    public java.io.File getCacheDir() { return dir; }
}
""")
    (root / "ErrnoException.java").write_text("""package android.system;
public class ErrnoException extends Exception {}
""")
    (root / "Os.java").write_text("""package android.system;
import java.nio.file.*;
public class Os {
    public long st_nlink;
    public static Os lstat(String path) throws ErrnoException {
        Os result=new Os();
        try {
            result.st_nlink=((Number)Files.getAttribute(Paths.get(path),"unix:nlink",LinkOption.NOFOLLOW_LINKS)).longValue();
        } catch (java.io.IOException e) { throw new ErrnoException(); }
        return result;
    }
}
""")
    subprocess.run(["javac", "-d", root, *root.glob("*.java"), src, here / "PreviewCacheTest.java"], check=True)
    subprocess.run(["java", "-ea", "-cp", root, "app.mindflow.mobile.PreviewCacheTest", root], check=True, timeout=90)
