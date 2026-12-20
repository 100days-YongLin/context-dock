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

    private static void require(boolean ok) throws IOException {
        if (!ok) throw new IOException("更新文件校验失败");
    }

    static AppUpdateFile parse(byte[] bytes) throws IOException {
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
        } catch (RuntimeException invalid) {
            throw new IOException();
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
        c.setRequestProperty("Accept-Encoding", "identity");
        try {
            require(c.getResponseCode() == 200);
            long length = c.getContentLengthLong();
            require(length == -1 || (expected == 0 ? length <= 65536 : length == expected));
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
                require(!Thread.currentThread().isInterrupted() && SystemClock.elapsedRealtime() < deadline);
                require(data.size() + n <= 65536);
                data.write(buffer, 0, n);
            }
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
        require(folder.isDirectory() || folder.mkdir());
        File part = new File(folder, "download.part.apk");
        HttpsURLConnection c = open("MindFlow-" + code + ".apk", size);
        try {
            try (InputStream in = c.getInputStream(); FileOutputStream out = new FileOutputStream(part)) {
                byte[] buffer = new byte[65536];
                int total = 0, last = -1;
                long deadline = SystemClock.elapsedRealtime() + 15 * 60000L;
                for (int n; (n = in.read(buffer)) != -1;) {
                    require(!Thread.currentThread().isInterrupted() && SystemClock.elapsedRealtime() < deadline
                        && n <= size - total);
                    out.write(buffer, 0, n);
                    total += n;
                    int percent = (int)(total * 100L / size);
                    if (percent != last) progress.accept(last = percent);
                }
                require(total == size);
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
        require(file.isFile() && file.length() == size);
        MessageDigest sum = MessageDigest.getInstance("SHA-256");
        try (InputStream in = new FileInputStream(file)) {
            byte[] buffer = new byte[65536];
            for (int n; (n = in.read(buffer)) != -1;) sum.update(buffer, 0, n);
        }
        StringBuilder hex = new StringBuilder();
        for (byte b : sum.digest()) hex.append(Integer.toHexString(256 + (b & 255)).substring(1));
        require(hash.contentEquals(hex));
        PackageManager pm = context.getPackageManager();
        int flags = Build.VERSION.SDK_INT >= 28 ? PackageManager.GET_SIGNING_CERTIFICATES : PackageManager.GET_SIGNATURES;
        PackageInfo current = pm.getPackageInfo(context.getPackageName(), flags);
        PackageInfo next = pm.getPackageArchiveInfo(file.getAbsolutePath(), flags);
        require(next != null && current.packageName.equals(next.packageName)
            && version(current) < code && version(next) == code && name.equals(next.versionName));
        Signature[] installed = signatures(current), candidate = signatures(next);
        require(installed != null && candidate != null && installed.length > 0 && installed.length == candidate.length
            && new HashSet<>(Arrays.asList(installed)).equals(new HashSet<>(Arrays.asList(candidate))));
    }
}
