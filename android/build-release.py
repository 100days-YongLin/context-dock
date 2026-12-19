#!/usr/bin/env python3
"""Offline internal Android build. Keep signing material outside the checkout."""
import fcntl
import hashlib
import os
from pathlib import Path
import re
import secrets
import shutil
import stat
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parent
HOME = Path.home()
BASE = HOME / "Library/Application Support/MindFlow"
OUT = BASE / "Builds/Android"
APK = OUT / "MindFlow.apk"
KEYS = BASE / "Signing/Android"
STORE = KEYS / "mindflow-internal.p12"
PASSWORD = KEYS / "store.pass"
PIN = KEYS / "certificate.sha256"
ALIAS = "mindflow-internal"
JAVA = Path(os.getenv("JAVA_HOME") or "/Applications/Android Studio.app/Contents/jbr/Contents/Home")
SDK = Path(os.getenv("ANDROID_HOME") or os.getenv("ANDROID_SDK_ROOT") or HOME / "Library/Android/sdk")
TOOLS = SDK / "build-tools/35.0.0"
CACHE = Path(os.getenv("GRADLE_USER_HOME") or HOME / ".gradle")


def require(ok, message):
    if not ok:
        raise SystemExit(message)


def private(path, directory=False):
    st = path.lstat()
    valid = (stat.S_ISDIR(st.st_mode) if directory else stat.S_ISREG(st.st_mode) and st.st_nlink == 1)
    require(valid and st.st_uid == os.getuid() and stat.S_IMODE(st.st_mode) == (0o700 if directory else 0o600),
            f"文件类型、属主或权限异常，请先核对 {path.name}")


def run(*args):
    # Never echo command output on a signing failure.
    result = subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    require(result.returncode == 0, f"{Path(args[0]).name} {args[1]} 失败，未替换 APK")
    return result.stdout


def keytool(action, *args):
    return run(JAVA / "bin/keytool", action, "-keystore", STORE, "-storetype", "PKCS12",
               "-alias", ALIAS, "-storepass:file", PASSWORD, *args)


def identity():
    # Exclusive directory creation reserves this identity. Even an incomplete
    # previous attempt must be inspected, never silently regenerated.
    fresh = not os.path.lexists(KEYS)
    if fresh:
        require(not os.path.lexists(APK), "已有安装包但签名目录缺失，请恢复原签名备份")
        KEYS.mkdir(mode=0o700)
        with PASSWORD.open("x", encoding="ascii") as stream:
            stream.write(secrets.token_hex(32) + "\n")
        keytool("-genkeypair", "-keyalg", "RSA", "-keysize", "3072", "-validity", "10000",
                "-dname", "CN=MindFlow Internal", "-noprompt")
    private(KEYS, True)
    for path in (PASSWORD, STORE):
        private(path)
    digest = hashlib.sha256(keytool("-exportcert")).hexdigest()
    if fresh:
        with PIN.open("x", encoding="ascii") as stream:
            stream.write(digest + "\n")
    private(PIN)
    require(PIN.read_bytes() == (digest + "\n").encode(), "签名证书与初始记录不一致，请恢复原签名")
    return digest


def verify(apk, digest):
    info = run(TOOLS / "apksigner", "verify", "--print-certs", apk).decode()
    signers = re.findall(r"^Signer #\d+ certificate SHA-256 digest: ([0-9a-f]+)$", info, re.M)
    require(signers == [digest], "安装包证书不匹配，已停止")
    badging = run(TOOLS / "aapt", "dump", "badging", apk).decode()
    package = re.search(r"^package: name='app\.mindflow\.mobile' versionCode='(\d+)'", badging, re.M)
    require(package and "application-debuggable" not in badging and
            "launchable-activity: name='app.mindflow.mobile.MainActivity'" in badging,
            "安装包 ID、入口或发行模式异常")
    return int(package.group(1))


def build(work):
    # Avoid wrapper downloads and checkout build outputs, including stale APKs.
    dist = CACHE / "wrapper/dists/gradle-8.14.3-bin"
    gradle = next((p for p in dist.glob("*/gradle-8.14.3/bin/gradle")
                   if (p.parents[2] / "gradle-8.14.3-bin.zip.ok").is_file()), None)
    require(gradle, "缺少 Gradle 8.14.3 bin 缓存，请查看 android/README.md")
    require((SDK / "platforms/android-35/android.jar").is_file() and (TOOLS / "apksigner").is_file(),
            "请准备 Android SDK 35 和 Build Tools 35.0.0")
    for name in ("settings.gradle", "build.gradle", "app/build.gradle"):
        (work / name).parent.mkdir(exist_ok=True)
        shutil.copyfile(ROOT / name, work / name)
    shutil.copytree(ROOT / "app/src/main", work / "app/src/main")
    for name in ("MainActivity", "LanClient", "WorkspaceView"):
        source = work / "app/src/main/java/app/mindflow/mobile" / (name + ".java")
        require(source.is_file() and source.stat().st_size, f"缺少 {name}.java，未签名")
    subprocess.run([gradle, "--offline", "--no-daemon", ":app:assembleRelease"], cwd=work, check=True)
    unsigned = work / "app/build/outputs/apk/release/app-release-unsigned.apk"
    run(TOOLS / "zipalign", "-c", "4", unsigned)
    return unsigned


def main():
    os.umask(0o077)
    os.environ.update(JAVA_HOME=str(JAVA), ANDROID_HOME=str(SDK))
    for name in ("JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS", "JDK_JAVA_OPTIONS"):
        os.environ.pop(name, None)
    os.environ["JAVA_TOOL_OPTIONS"] = f'-Duser.home="{HOME}"'
    with tempfile.TemporaryDirectory(prefix="mindflow-release-") as temp:
        unsigned = build(Path(temp))
        for folder in (BASE, BASE / "Builds", OUT, BASE / "Signing"):
            folder.mkdir(mode=0o700, parents=True, exist_ok=True)
            st = folder.lstat()
            require(stat.S_ISDIR(st.st_mode) and st.st_uid == os.getuid() and not st.st_mode & 0o022,
                    f"输出目录不安全，请检查 {folder.name}")
        private(OUT, True)
        private(KEYS.parent, True)
        with (OUT / ".build.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            digest = identity()
            old = 0
            if os.path.lexists(APK):
                private(APK)
                old = verify(APK, digest)
            with tempfile.TemporaryDirectory(dir=OUT) as stage:
                signed = Path(stage) / APK.name
                run(TOOLS / "apksigner", "sign", "--ks", STORE, "--ks-key-alias", ALIAS,
                    "--ks-pass", "file:" + str(PASSWORD), "--v4-signing-enabled", "false",
                    "--out", signed, unsigned)
                private(signed)
                version = verify(signed, digest)
                require(version >= old, "versionCode 低于现有 APK，已停止")
                os.replace(signed, APK)
                print(f"MindFlow release · versionCode {version} · {APK}")


if __name__ == "__main__":
    try:
        main()
    except (OSError, subprocess.CalledProcessError) as error:
        raise SystemExit(f"构建未完成，请检查本机工具与签名目录（{type(error).__name__}）") from None
