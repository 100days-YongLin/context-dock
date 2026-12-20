package app.mindflow.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;

import java.io.File;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;

/** Retained with the connection. Only the resumed Activity may own a window or launch an intent. */
public final class AppUpdate {
    private static final int PERMISSION = 4861, INSTALLER = 4862;
    private static final long DAY = 86400000L;
    private static final ExecutorService IO = Executors.newSingleThreadExecutor();
    private enum Stage { IDLE, CHECKING, OFFER, DOWNLOADING, READY, SETTINGS, RETURNED, VERIFYING, INSTALLING, MESSAGE }

    private final Context app;
    private final Handler main = new Handler(Looper.getMainLooper());
    private MainActivity owner;
    private AlertDialog dialog;
    private Stage stage = Stage.IDLE;
    private AppUpdateFile release;
    private byte[] metadata;
    private Future<?> job;
    private int generation, percent;
    private boolean manual, denied;
    private String message = "", badge = "";

    AppUpdate(Activity activity, Bundle saved) {
        app = activity.getApplicationContext();
        byte[] pending = saved == null ? null : saved.getByteArray("updatePermission");
        if (pending != null) {
            try {
                release = AppUpdateFile.parse(pending);
                metadata = pending;
                stage = Stage.SETTINGS;
                manual = true;
            } catch (Exception ignored) { /* Missing state requires a fresh manual check. */ }
        }
    }

    public static void check(Activity activity) {
        if (!(activity instanceof MainActivity)) return;
        AppUpdate updates = ((MainActivity)activity).updates();
        if (updates.owner != activity) return;
        if (updates.stage == Stage.IDLE) updates.start(true);
        else {
            updates.manual = true;
            updates.render();
        }
    }

    void save(Bundle out) {
        if (stage == Stage.SETTINGS || stage == Stage.RETURNED) out.putByteArray("updatePermission", metadata);
    }

    void resume(MainActivity activity) {
        owner = activity;
        activity.updateBadge(badge);
        if (stage == Stage.SETTINGS) {
            // Recreated without a settings result. Require another explicit tap.
            move(Stage.READY);
        } else if (stage == Stage.RETURNED) {
            if (allowed()) verifyAndInstall();
            else {
                denied = true;
                move(Stage.READY);
            }
        } else if (stage == Stage.IDLE && AppUpdateFile.automatic(app)) {
            start(false);
        } else render();
    }

    void pause(Activity activity) {
        if (owner != activity) return;
        owner = null;
        dismiss();
        if (stage == Stage.VERIFYING) {
            cancel();
            stage = Stage.READY;
        }
    }

    void cancel() {
        generation++;
        if (job != null) job.cancel(true);
        job = null;
    }

    boolean result(int request) {
        if (request == PERMISSION) {
            if (stage == Stage.SETTINGS) {
                stage = Stage.RETURNED;
                // Some permission controllers return without pausing the caller.
                main.post(() -> {
                    if (owner != null && stage == Stage.RETURNED) resume(owner);
                });
            }
            return true;
        }
        if (request != INSTALLER) return false;
        if (stage == Stage.INSTALLING) close();
        return true;
    }

    private void start(boolean user) {
        manual = user;
        denied = false;
        move(Stage.CHECKING);
        int ticket = ++generation;
        job = IO.submit(() -> {
            String currentLabel = "";
            try {
                PackageInfo current = app.getPackageManager().getPackageInfo(app.getPackageName(), 0);
                currentLabel = "当前版本 " + current.versionName + "。\n";
                long installed = AppUpdateFile.version(current);
                SharedPreferences prefs = preferences();
                if (!user && throttled(prefs, System.currentTimeMillis())) {
                    String hint = prefs.contains("verifiedAt") && prefs.getLong("code", 0) > installed
                        ? prefs.getString("name", "") : "";
                    main.post(() -> {
                        if (ticket != generation) return;
                        if (manual) { start(true); return; }
                        setBadge(hint);
                        close();
                    });
                    return;
                }
                byte[] raw = AppUpdateFile.manifest();
                AppUpdateFile next = AppUpdateFile.parse(raw);
                if (next.code == installed && !next.name.equals(current.versionName)) {
                    unavailable(ticket, currentLabel + "更新清单的版本号与版本名称不一致，请稍后重试。");
                    return;
                }
                File[] cached = AppUpdateFile.directory(app).listFiles();
                if (cached != null) for (File file : cached)
                    if (!file.equals(next.apk(app)) || next.code <= installed) file.delete();
                main.post(() -> {
                    if (ticket != generation) return;
                    prefs.edit().remove("last").remove("failedAt").putLong("verifiedAt", System.currentTimeMillis())
                        .putLong("code", next.code).putString("name", next.name).apply();
                    setBadge(next.code > installed ? next.name : "");
                    if (!manual) { close(); return; }
                    if (next.code < installed) {
                        notice("当前版本 " + current.versionName + " 高于更新源提供的版本，已保留当前版本。");
                        return;
                    }
                    if (next.code == installed) { notice("当前已是最新版本 " + current.versionName); return; }
                    release = next;
                    metadata = raw;
                    move(Stage.OFFER);
                });
            } catch (Exception e) {
                unavailable(ticket, currentLabel + AppUpdateFile.explain(e, "暂时无法检查更新，请稍后重试。"));
            }
        });
    }

    private SharedPreferences preferences() {
        return app.getSharedPreferences("app-updates", Context.MODE_PRIVATE);
    }

    // Older builds wrote "last" before starting the request, even on failure.
    // Only cache a verified response for a day. Manual checks always bypass both intervals.
    static boolean throttled(SharedPreferences prefs, long now) {
        boolean failed = prefs.contains("failedAt");
        long last = prefs.getLong(failed ? "failedAt" : "verifiedAt", 0);
        return last > 0 && last <= now && now - last < (failed ? DAY / 4 : DAY);
    }

    private void unavailable(int ticket, String text) {
        main.post(() -> {
            if (ticket != generation) return;
            preferences().edit().remove("last").remove("verifiedAt").remove("code").remove("name")
                .putLong("failedAt", System.currentTimeMillis()).apply();
            setBadge("");
            if (manual) notice(text);
            else close();
        });
    }

    private void setBadge(String version) {
        badge = version;
        if (owner != null) owner.updateBadge(version);
    }

    private void download() {
        AppUpdateFile target = release;
        int ticket = ++generation;
        percent = 0;
        move(Stage.DOWNLOADING);
        job = IO.submit(() -> {
            try {
                if (target.apk(app).isFile()) {
                    try { target.verify(app, target.apk(app)); }
                    catch (Exception stale) {
                        if (!target.apk(app).delete()) throw stale;
                    }
                }
                if (!target.apk(app).isFile()) target.download(app, value -> main.post(() -> {
                    if (ticket != generation || stage != Stage.DOWNLOADING) return;
                    percent = value;
                    if (dialog != null) dialog.setMessage(progress());
                }));
                main.post(() -> { if (ticket == generation) move(Stage.READY); });
            } catch (Exception e) {
                unavailable(ticket, AppUpdateFile.explain(e, "下载未完成，请检查网络和可用存储空间后重试。"));
            }
        });
    }

    private boolean allowed() {
        try { return app.getPackageManager().canRequestPackageInstalls(); }
        catch (RuntimeException e) { return false; }
    }

    private void install() {
        if (owner == null) return;
        if (allowed()) { verifyAndInstall(); return; }
        try {
            move(Stage.SETTINGS);
            owner.startActivityForResult(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.fromParts("package", app.getPackageName(), null)), PERMISSION);
        } catch (RuntimeException unavailable) {
            notice("无法打开安装授权页，请在系统设置中允许 MindFlow 安装应用。");
        }
    }

    private void verifyAndInstall() {
        AppUpdateFile target = release;
        int ticket = ++generation;
        move(Stage.VERIFYING);
        job = IO.submit(() -> {
            try {
                target.verify(app, target.apk(app));
                main.post(() -> {
                    if (ticket != generation || owner == null || owner.isFinishing() || owner.isDestroyed()
                        || stage != Stage.VERIFYING) return;
                    if (!allowed()) { denied = true; move(Stage.READY); return; }
                    try {
                        Intent intent = new Intent(Intent.ACTION_VIEW)
                            .setDataAndType(AppUpdateProvider.uri(app, target.hash), AppUpdateProvider.MIME)
                            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                        ResolveInfo installer = app.getPackageManager().resolveActivity(intent,
                            PackageManager.MATCH_DEFAULT_ONLY | PackageManager.MATCH_SYSTEM_ONLY);
                        if (installer == null || installer.activityInfo == null) throw new IllegalStateException();
                        intent.setClassName(installer.activityInfo.packageName, installer.activityInfo.name);
                        move(Stage.INSTALLING);
                        owner.startActivityForResult(intent, INSTALLER);
                    } catch (RuntimeException unavailable) {
                        notice("无法启动系统安装程序，请检查设备的安装限制。");
                    }
                });
            } catch (Exception e) {
                unavailable(ticket, AppUpdateFile.explain(e, "安装包已失效，请重新检查更新。"));
            }
        });
    }

    private void close() {
        cancel();
        manual = false;
        release = null;
        metadata = null;
        move(Stage.IDLE);
    }

    private void notice(String text) {
        message = text;
        move(Stage.MESSAGE);
    }

    private void move(Stage next) {
        stage = next;
        render();
    }

    private String progress() {
        return percent == 100 ? "正在校验安装包…" : "正在下载更新 · " + percent + "%";
    }

    private void dismiss() {
        if (dialog != null) dialog.dismiss();
        dialog = null;
    }

    private void render() {
        dismiss();
        if (owner == null || owner.isFinishing() || owner.isDestroyed() || !manual) return;
        AlertDialog.Builder builder = new AlertDialog.Builder(owner).setTitle("MindFlow 更新")
            .setOnCancelListener(d -> close());
        switch (stage) {
            case CHECKING: builder.setMessage("正在检查更新…"); break;
            case DOWNLOADING: builder.setMessage(progress()); break;
            case VERIFYING: builder.setMessage("正在核对安装包…"); break;
            case OFFER:
                builder.setTitle("MindFlow " + release.name)
                    .setMessage(release.notes + "\n\n安装包大小 " + ((release.size + 1023) / 1024) + " KB")
                    .setPositiveButton("下载更新", (d, which) -> download());
                break;
            case READY:
                boolean permission = allowed();
                String text = permission ? "已校验版本和签名，下一步由系统确认安装。"
                    : (denied ? "尚未获得安装权限。" : "") + "请允许 MindFlow 安装应用，返回后由系统确认安装。";
                builder.setTitle("MindFlow " + release.name).setMessage(text)
                    .setPositiveButton(permission ? "安装" : "去授权", (d, which) -> install());
                break;
            case MESSAGE:
                builder.setMessage(message).setPositiveButton("知道了", (d, which) -> close());
                break;
            default: return;
        }
        if (stage != Stage.MESSAGE) builder.setNegativeButton("取消", (d, which) -> close());
        dialog = builder.show();
    }
}
