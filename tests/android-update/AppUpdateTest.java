package app.mindflow.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.Instrumentation;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Bundle;
import android.os.SystemClock;
import android.provider.Settings;
import android.widget.TextView;
import java.io.*;
import java.lang.reflect.Field;
import java.net.*;
import java.security.MessageDigest;
import java.security.cert.Certificate;
import java.util.Arrays;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONObject;
import static java.nio.charset.StandardCharsets.UTF_8;

public final class AppUpdateTest extends Instrumentation {
    private static volatile byte[] manifest, payload;
    private static volatile int status = 200, apkStatus = 200;
    private static volatile long length = -1;
    private static volatile CountDownLatch started;
    private static final AtomicInteger checks = new AtomicInteger(), downloads = new AtomicInteger();
    private volatile Intent intercepted;
    private MainActivity activity;
    private boolean allow;

    private static void require(boolean result) { if (!result) throw new AssertionError(); }
    private interface Attempt { void run() throws Exception; }
    private static void reject(Attempt attempt) throws Exception {
        try { attempt.run(); } catch (Exception expected) { return; }
        throw new AssertionError("unsafe acceptance");
    }

    private static final class Fake extends HttpsURLConnection {
        private byte[] body;
        Fake(URL url) { super(url); }
        public void connect() {}
        public void disconnect() {}
        public boolean usingProxy() { return false; }
        public Certificate[] getLocalCertificates() { return null; }
        public Certificate[] getServerCertificates() { return null; }
        public String getCipherSuite() { return "fixture"; }
        public long getContentLengthLong() { return length; }
        public InputStream getInputStream() { return new ByteArrayInputStream(body); }
        public int getResponseCode() throws IOException {
            require(!getInstanceFollowRedirects() && getRequestProperty("Authorization") == null
                && getRequestProperty("Cookie") == null && "GET".equals(getRequestMethod()));
            if (status == -1) throw new SocketTimeoutException("fixture-private");
            if (status == -2) throw new javax.net.ssl.SSLHandshakeException("fixture-private");
            if (status == -3) throw new UnknownHostException("fixture-private");
            if (url.toString().equals(AppUpdateFile.BASE + "stable.json")) {
                checks.incrementAndGet();
                body = manifest;
                if (started != null) {
                    started.countDown();
                    // Simulate a slow transport returning after the dialog is cancelled.
                    SystemClock.sleep(300);
                    return 503;
                }
                SystemClock.sleep(100);
                return status;
            } else {
                require(url.toString().equals(AppUpdateFile.BASE + "MindFlow-7.apk"));
                downloads.incrementAndGet();
                body = payload;
            }
            SystemClock.sleep(100);
            return apkStatus;
        }
    }

    private byte[] asset(String name) throws Exception {
        try (InputStream in = getTargetContext().getAssets().open(name + ".apk")) {
            ByteArrayOutputStream data = new ByteArrayOutputStream();
            byte[] b = new byte[4096];
            for (int n; (n = in.read(b)) != -1;) data.write(b, 0, n);
            return data.toByteArray();
        }
    }

    private static JSONObject metadata(byte[] apk) throws Exception {
        StringBuilder hash = new StringBuilder();
        for (byte b : MessageDigest.getInstance("SHA-256").digest(apk)) hash.append(String.format("%02x", b));
        return new JSONObject().put("versionCode", 7).put("versionName", "1.5.0").put("size", apk.length)
            .put("sha256", hash.toString()).put("notes", "Fixture");
    }

    private void click(String text) throws Exception {
        Field f = AppUpdate.class.getDeclaredField("dialog");
        f.setAccessible(true);
        for (int i = 0; i < 200; i++) {
            boolean[] clicked = {false};
            runOnMainSync(() -> {
                try {
                    AlertDialog dialog = (AlertDialog)f.get(activity.updates());
                    if (dialog != null && dialog.isShowing() && text.contentEquals(dialog.getButton(-1).getText())) {
                        clicked[0] = dialog.getButton(-1).performClick();
                    }
                } catch (Exception e) { throw new AssertionError(e); }
            });
            if (clicked[0]) { waitForIdleSync(); return; }
            SystemClock.sleep(25);
        }
        throw new AssertionError(text);
    }

    private void expectNotice(String expected) throws Exception {
        Field field = AppUpdate.class.getDeclaredField("dialog");
        field.setAccessible(true);
        for (int i = 0; i < 150; i++) {
            String[] result = {null};
            runOnMainSync(() -> {
                try {
                    AlertDialog shown = (AlertDialog)field.get(activity.updates());
                    if (shown == null || !shown.isShowing() || !"知道了".contentEquals(shown.getButton(-1).getText())) return;
                    TextView message = shown.findViewById(android.R.id.message);
                    result[0] = message.getText().toString();
                } catch (Exception e) { throw new AssertionError(e); }
            });
            if (result[0] != null) {
                require(result[0].contains(expected) && !result[0].contains("fixture-private"));
                require(expected.equals("最新版本") == result[0].contains("最新版本"));
                click("知道了");
                return;
            }
            SystemClock.sleep(25);
        }
        throw new AssertionError(expected);
    }

    private void checkNotice(int response, String expected) throws Exception {
        status = response;
        int before = checks.get();
        runOnMainSync(() -> AppUpdate.check(activity));
        expectNotice(expected);
        if (response > 0) require(checks.get() == before + 1);
        require(downloads.get() == 0 && intercepted == null);
    }

    private void unavailableSources(Context ctx, byte[] good) throws Exception {
        SharedPreferences prefs = ctx.getSharedPreferences("app-updates", Context.MODE_PRIVATE);
        long now = System.currentTimeMillis();
        prefs.edit().clear().putLong("last", now).putLong("code", 7).putString("name", "stale").apply();
        require(!AppUpdate.throttled(prefs, now));
        byte[] valid = manifest;
        manifest = "{\"ok\":false,\"error\":\"无此接口\"}".getBytes(UTF_8);
        checkNotice(404, "暂未提供版本清单");
        require(!prefs.contains("code") && !prefs.contains("name") && !prefs.contains("verifiedAt"));
        long failed = prefs.getLong("failedAt", 0);
        require(AppUpdate.throttled(prefs, failed + 1) && !AppUpdate.throttled(prefs, failed + 21600000L));
        checkNotice(204, "暂未提供版本清单");
        checkNotice(410, "暂未提供版本清单");
        checkNotice(503, "更新服务暂时不可用");
        checkNotice(302, "跳转");
        checkNotice(-1, "超时");
        checkNotice(-2, "安全连接");
        checkNotice(-3, "检查网络");
        checkNotice(200, "格式异常");
        manifest = valid;
        length = 65537;
        checkNotice(200, "过大");
        length = valid.length + 1;
        checkNotice(200, "不完整");
        length = -1;
        JSONObject current = metadata(good).put("versionCode", 6);
        manifest = current.toString().getBytes(UTF_8);
        checkNotice(200, "不一致");
        manifest = current.put("versionName", "1.4.0").toString().getBytes(UTF_8);
        checkNotice(200, "最新版本");
        long verified = prefs.getLong("verifiedAt", 0);
        require(!prefs.contains("failedAt") && AppUpdate.throttled(prefs, verified + 21600000L)
            && !AppUpdate.throttled(prefs, verified + 86400000L));
        started = new CountDownLatch(1);
        runOnMainSync(() -> AppUpdate.check(activity));
        require(started.await(3, TimeUnit.SECONDS));
        Field field = AppUpdate.class.getDeclaredField("dialog");
        field.setAccessible(true);
        runOnMainSync(() -> {
            try { ((AlertDialog)field.get(activity.updates())).cancel(); }
            catch (Exception e) { throw new AssertionError(e); }
        });
        started = null;
        SystemClock.sleep(450);
        waitForIdleSync();
        require(prefs.getLong("verifiedAt", 0) == verified && !prefs.contains("failedAt"));
        manifest = current.put("versionCode", 5).toString().getBytes(UTF_8);
        checkNotice(200, "高于更新源");
        manifest = valid;
        runOnMainSync(() -> AppUpdate.check(activity));
        apkStatus = 404;
        click("下载更新");
        expectNotice("暂未提供该安装包");
        require(!prefs.contains("code") && intercepted == null);
        checks.set(0);
        downloads.set(0);
        apkStatus = status = 200;
    }

    private void test() throws Exception {
        Context ctx = getTargetContext();
        require(ctx.getPackageName().equals("app.mindflow.updatetest") && !AppUpdateFile.automatic(ctx));
        URL.setURLStreamHandlerFactory(protocol -> !"https".equals(protocol) ? null : new URLStreamHandler() {
            @Override protected URLConnection openConnection(URL url) { return new Fake(url); }
        });
        byte[] good = asset("valid");
        manifest = metadata(good).toString().getBytes(UTF_8);
        AppUpdateFile release = AppUpdateFile.parse(manifest);
        for (String key : new String[]{"versionCode","size","versionName","sha256","notes"}) {
            JSONObject bad = metadata(good);
            bad.remove(key);
            reject(() -> AppUpdateFile.parse(bad.toString().getBytes(UTF_8)));
        }
        for (String bad : new String[]{"\"7\"", "7.1", "-1", "0", "2147483648", "7,\"versionCode\":7"})
            reject(() -> AppUpdateFile.parse(new String(manifest, UTF_8).replace(":7,", ":" + bad + ",").getBytes(UTF_8)));
        apkStatus = status = 302;
        reject(AppUpdateFile::manifest);
        reject(() -> release.download(ctx, ignored -> {}));
        apkStatus = status = 200;
        for (String name : new String[]{"other","foreign"}) {
            payload = asset(name);
            AppUpdateFile file = AppUpdateFile.parse(metadata(payload).toString().getBytes(UTF_8));
            reject(() -> file.download(ctx, ignored -> {}));
        }
        for (int delta : new int[]{-1,0,1}) {
            payload = Arrays.copyOf(good, good.length + delta);
            payload[0] ^= 1;
            reject(() -> release.download(ctx, ignored -> {}));
        }
        payload = good;
        reject(() -> AppUpdateFile.parse(metadata(good).put("versionName","wrong").toString().getBytes(UTF_8))
            .download(ctx, ignored -> {}));
        release.download(ctx, ignored -> {});
        Uri uri = AppUpdateProvider.uri(ctx, release.hash);
        try (InputStream in = ctx.getContentResolver().openInputStream(uri)) { require(in.read() == 'P'); }
        reject(() -> ctx.getContentResolver().openOutputStream(uri));
        reject(() -> ctx.getContentResolver().openInputStream(Uri.withAppendedPath(uri,"extra")));
        require(release.apk(ctx).delete());
        checks.set(0);
        downloads.set(0);
        activity = (MainActivity)startActivitySync(new Intent(ctx, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        SystemClock.sleep(400);
        require(checks.get() == 0);
        addMonitor(new ActivityMonitor() {
            @Override public ActivityResult onStartActivity(Intent intent) {
                intercepted = intent;
                return new ActivityResult(Activity.RESULT_CANCELED, null);
            }
        });
        unavailableSources(ctx, good);
        runOnMainSync(() -> {
            AppUpdate.check(activity);
            AppUpdate.check(activity);
            activity.updates().pause(activity);
        });
        SystemClock.sleep(250);
        require(checks.get() == 1 && downloads.get() == 0 && intercepted == null);
        runOnMainSync(() -> activity.updates().resume(activity));
        click("下载更新");
        click(allow ? "安装" : "去授权");
        for (int i = 0; intercepted == null && i < 100; i++) SystemClock.sleep(30);
        require(downloads.get() == 1 && intercepted != null);
        if (allow) {
            require(Intent.ACTION_VIEW.equals(intercepted.getAction()) && uri.equals(intercepted.getData()));
            require(intercepted.getComponent() != null && (intercepted.getFlags() & Intent.FLAG_GRANT_READ_URI_PERMISSION) != 0);
            intercepted = null;
            // Simulate recreation while the permission controller was in front.
            Bundle saved = new Bundle();
            saved.putByteArray("updatePermission", manifest);
            runOnMainSync(() -> {
                AppUpdate restored = new AppUpdate(activity, saved);
                require(!restored.result(321));
                require(restored.result(4861));
                restored.resume(activity);
            });
            for (int i = 0; intercepted == null && i < 100; i++) SystemClock.sleep(30);
            require(intercepted != null && Intent.ACTION_VIEW.equals(intercepted.getAction()));
            intercepted = null;
            try (FileOutputStream out = new FileOutputStream(release.apk(ctx))) { out.write(1); }
            AppUpdate[] changed = new AppUpdate[1];
            runOnMainSync(() -> {
                changed[0] = new AppUpdate(activity, saved);
                changed[0].result(4861);
                changed[0].resume(activity);
            });
            SystemClock.sleep(400);
            require(intercepted == null);
            runOnMainSync(() -> changed[0].pause(activity));
        } else {
            require(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES.equals(intercepted.getAction()));
            require(intercepted.getDataString().equals("package:" + ctx.getPackageName()));
            click("去授权");
        }
    }

    @Override public void onCreate(Bundle args) {
        super.onCreate(args);
        allow = "allow".equals(args.getString("access"));
        start();
    }

    @Override public void onStart() {
        Bundle result = new Bundle();
        int code = 0;
        try { test(); result.putString("result", "passed"); code = -1; }
        catch (Throwable t) { result.putString("result", t.getClass().getSimpleName() + " " + Arrays.toString(t.getStackTrace())); }
        finally {
            if (activity != null) runOnMainSync(activity::finish);
            finish(code, result);
        }
    }
}
