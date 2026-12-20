package app.mindflow.mobile;

import android.content.Context;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.os.Build;
import android.os.SystemClock;
import android.util.JsonReader;
import android.util.JsonToken;

import java.io.*;
import java.net.URL;
import java.net.SocketTimeoutException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;
import java.util.function.IntConsumer;
import javax.net.ssl.HttpsURLConnection;

/** Public static resources only. No account, cookies from CloudClient or server-supplied URLs. */
final class AppUpdateFile {
    static final String BASE = "https://teuriwrjljmy.sealoshzh.site/mindflow/updates/";
    static final String PACKAGE = "app.mindflow.mobile";
    static final int MAX_SIZE = 256 * 1024 * 1024;
    final int code, size;
    final String name, hash, notes;

    private AppUpdateFile(int code, String name, String hash, int size, String notes) {
        this.code = code;
        this.name = name;
        this.hash = hash;
        this.size = size;
        this.notes = notes;
    }

    static boolean automatic(Context context) {
        int flags = context.getApplicationInfo().flags;
        return PACKAGE.equals(context.getPackageName())
            && (flags & (ApplicationInfo.FLAG_DEBUGGABLE | ApplicationInfo.FLAG_TEST_ONLY)) == 0;
    }

    // Only fixed client messages may reach the UI. Never display a response body,
    // TLS details, filesystem paths or an arbitrary exception message.
    static final class Failure extends IOException {
        private Failure(String message) { super(message); }
    }

    static String explain(Exception error, String fallback) {
        if (error instanceof Failure) return error.getMessage();
        if (error instanceof SocketTimeoutException) return "连接更新服务超时，请稍后重试。";
        if (error instanceof javax.net.ssl.SSLException) return "无法建立安全连接，请检查系统时间和网络。";
        if (error instanceof java.net.UnknownHostException || error instanceof java.net.SocketException)
            return "无法连接更新服务，请检查网络后重试。";
        return fallback;
    }

    private static void require(boolean ok) throws IOException {
        if (!ok) throw new IOException();
    }

    static AppUpdateFile parse(byte[] bytes) throws IOException {
        try {
            return parseManifest(bytes);
        } catch (IOException | RuntimeException invalid) {
            throw new Failure("更新清单格式异常，无法确认版本，请稍后重试。");
        }
    }

    private static AppUpdateFile parseManifest(byte[] bytes) throws IOException {
        require(bytes.length > 0 && bytes.length <= 65536);
        String json = new String(bytes, StandardCharsets.UTF_8);
        require(Arrays.equals(bytes, json.getBytes(StandardCharsets.UTF_8)));
        int code = 0, size = 0;
        String name = "", hash = "", notes = "";
        Set<String> keys = new HashSet<>();
        try (JsonReader reader = new JsonReader(new StringReader(json))) {
            reader.beginObject();
            while (reader.hasNext()) {
                String key = reader.nextName();
                require(keys.add(key));
                boolean number = key.equals("versionCode") || key.equals("size");
                require(reader.peek() == (number ? JsonToken.NUMBER : JsonToken.STRING));
                String value = reader.nextString();
                if (number) require(value.matches("[1-9][0-9]{0,9}"));
                switch (key) {
                    case "versionCode": code = Integer.parseInt(value); break;
                    case "size": size = Integer.parseInt(value); break;
                    case "versionName": name = value; break;
                    case "sha256": hash = value; break;
                    case "notes": notes = value; break;
                    default: throw new IOException();
                }
            }
            reader.endObject();
            require(reader.peek() == JsonToken.END_DOCUMENT);
        }
        require(keys.size() == 5 && code > 0 && code <= 2100000000 && size > 0 && size <= MAX_SIZE
            && !name.trim().isEmpty() && name.length() <= 128 && !name.matches("(?s).*\\p{Cntrl}.*")
            && hash.matches("[a-f0-9]{64}") && notes.getBytes(StandardCharsets.UTF_8).length <= 8192);
        return new AppUpdateFile(code, name, hash, size, notes);
    }

    private static HttpsURLConnection open(String file, int expected) throws IOException {
        HttpsURLConnection c = (HttpsURLConnection) new URL(BASE + file).openConnection();
        c.setInstanceFollowRedirects(false);
        c.setConnectTimeout(10000);
        c.setReadTimeout(20000);
        c.setUseCaches(false);
        c.setRequestProperty("Cache-Control", "no-cache");
        c.setRequestProperty("Accept-Encoding", "identity");
        try {
            int status = c.getResponseCode();
            if (status == 404 || status == 410 || status == 204)
                throw new Failure(expected == 0 ? "更新源暂未提供版本清单，无法确认是否有新版本。"
                    : "更新源暂未提供该安装包，请稍后重新检查更新。");
            if (status >= 300 && status < 400) throw new Failure("更新地址发生跳转，已停止访问。");
            if (status != 200) throw new Failure("更新服务暂时不可用，请稍后重试。");
            long length = c.getContentLengthLong();
            if (length != -1 && (expected == 0 ? length > 65536 : length != expected))
                throw new Failure(expected == 0 ? "更新清单过大，已停止读取。" : "安装包大小与清单不符，已停止下载。");
            return c;
        } catch (IOException | RuntimeException e) {
            c.disconnect();
            throw e;
        }
    }

    static byte[] manifest() throws IOException {
        HttpsURLConnection c = open("stable.json", 0);
        try (InputStream in = c.getInputStream()) {
            ByteArrayOutputStream data = new ByteArrayOutputStream();
            byte[] buffer = new byte[4096];
            long deadline = SystemClock.elapsedRealtime() + 30000L;
            for (int n; (n = in.read(buffer)) != -1;) {
                if (SystemClock.elapsedRealtime() >= deadline) throw new SocketTimeoutException();
                require(!Thread.currentThread().isInterrupted());
                if (data.size() + n > 65536) throw new Failure("更新清单过大，已停止读取。");
                data.write(buffer, 0, n);
            }
            long expected = c.getContentLengthLong();
            if (expected >= 0 && expected != data.size()) throw new Failure("更新清单接收不完整，请重新检查更新。");
            return data.toByteArray();
        } finally {
            c.disconnect();
        }
    }

    static File directory(Context context) {
        return new File(context.getCacheDir(), "updates");
    }

    File apk(Context context) {
        return new File(directory(context), hash + ".apk");
    }

    void download(Context context, IntConsumer progress) throws Exception {
        File folder = directory(context);
        if (!folder.isDirectory() && !folder.mkdir()) throw new Failure("无法保存安装包，请检查可用存储空间。");
        File part = new File(folder, "download.part.apk");
        HttpsURLConnection c = open("MindFlow-" + code + ".apk", size);
        try {
            try (InputStream in = c.getInputStream(); FileOutputStream out = new FileOutputStream(part)) {
                byte[] buffer = new byte[65536];
                int total = 0, last = -1;
                long deadline = SystemClock.elapsedRealtime() + 15 * 60000L;
                for (int n; (n = in.read(buffer)) != -1;) {
                    if (SystemClock.elapsedRealtime() >= deadline) throw new SocketTimeoutException();
                    require(!Thread.currentThread().isInterrupted());
                    if (n > size - total) throw new Failure("安装包大小与清单不符，已停止下载。");
                    out.write(buffer, 0, n);
                    total += n;
                    int percent = (int)(total * 100L / size);
                    if (percent != last) progress.accept(last = percent);
                }
                if (total != size) throw new Failure("安装包下载不完整，请重新下载。");
            }
            verify(context, part);
            require(!Thread.currentThread().isInterrupted() && part.renameTo(apk(context)));
        } finally {
            c.disconnect();
            part.delete();
        }
    }

    static long version(PackageInfo info) {
        return Build.VERSION.SDK_INT >= 28 ? info.getLongVersionCode() : info.versionCode;
    }

    private static Signature[] signatures(PackageInfo info) {
        if (Build.VERSION.SDK_INT < 28) return info.signatures;
        return info.signingInfo == null ? null : info.signingInfo.getApkContentsSigners();
    }

    void verify(Context context, File file) throws Exception {
        if (!file.isFile() || file.length() != size) throw new Failure("安装包已失效，请重新下载。");
        MessageDigest sum = MessageDigest.getInstance("SHA-256");
        try (InputStream in = new FileInputStream(file)) {
            byte[] buffer = new byte[65536];
            for (int n; (n = in.read(buffer)) != -1;) sum.update(buffer, 0, n);
        }
        StringBuilder hex = new StringBuilder();
        for (byte b : sum.digest()) hex.append(Integer.toHexString(256 + (b & 255)).substring(1));
        if (!hash.contentEquals(hex)) throw new Failure("安装包完整性校验失败，已停止安装。");
        PackageManager pm = context.getPackageManager();
        int flags = Build.VERSION.SDK_INT >= 28 ? PackageManager.GET_SIGNING_CERTIFICATES : PackageManager.GET_SIGNATURES;
        PackageInfo current = pm.getPackageInfo(context.getPackageName(), flags);
        PackageInfo next = pm.getPackageArchiveInfo(file.getAbsolutePath(), flags);
        if (next == null || !current.packageName.equals(next.packageName)
            || version(current) >= code || version(next) != code || !name.equals(next.versionName))
            throw new Failure("安装包的应用或版本不匹配，已停止安装。");
        Signature[] installed = signatures(current), candidate = signatures(next);
        if (installed == null || candidate == null || installed.length == 0 || installed.length != candidate.length
            || !new HashSet<>(Arrays.asList(installed)).equals(new HashSet<>(Arrays.asList(candidate))))
            throw new Failure("安装包签名与当前应用不一致，已停止安装。");
    }
}
