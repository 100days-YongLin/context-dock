package app.mindflow.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.Instrumentation;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.os.SystemClock;
import android.provider.Settings;
import java.io.*;
import java.lang.reflect.Field;
import java.net.*;
import java.security.MessageDigest;
import java.security.cert.Certificate;
import java.util.Arrays;
import java.util.concurrent.atomic.AtomicInteger;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONObject;
import static java.nio.charset.StandardCharsets.UTF_8;

public final class AppUpdateTest extends Instrumentation {
    private static volatile byte[] manifest, payload;
    private static volatile int status = 200;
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
        public long getContentLengthLong() { return -1; }
        public InputStream getInputStream() { return new ByteArrayInputStream(body); }
        public int getResponseCode() {
            require(!getInstanceFollowRedirects() && getRequestProperty("Authorization") == null);
            if (url.toString().equals(AppUpdateFile.BASE + "stable.json")) {
                checks.incrementAndGet();
                body = manifest;
            } else {
                require(url.toString().equals(AppUpdateFile.BASE + "MindFlow-7.apk"));
                downloads.incrementAndGet();
                body = payload;
            }
            SystemClock.sleep(100);
            return status;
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
        status = 302;
        reject(AppUpdateFile::manifest);
        reject(() -> release.download(ctx, ignored -> {}));
        status = 200;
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
