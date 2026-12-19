package app.mindflow.mobile;

import android.app.Activity;
import android.content.Intent;
import android.content.res.Configuration;
import android.graphics.Insets;
import android.os.Build;
import android.os.Bundle;
import android.os.SystemClock;
import android.view.View;
import android.view.WindowInsets;
import android.view.inputmethod.InputMethodManager;
import android.widget.FrameLayout;
import android.window.OnBackInvokedDispatcher;
import java.util.Collections;
import java.util.List;

public final class MainActivity extends Activity implements LanClient.Listener {
    // Retain only the application-scoped client on configuration changes. Never
    // parcel a cookie, pairing code, message or download into the saved state.
    private static final class Connection implements LanClient.Listener {
        final LanClient client;
        LanClient.Listener listener;

        Connection(Activity activity) {
            client = new LanClient(activity.getApplicationContext(), this);
        }

        @Override public void onPeers(List<LanClient.Peer> peers) {
            if (listener != null) listener.onPeers(peers);
        }

        @Override public void onState(String state, String message, String code, String fp, long remainingMs) {
            if (listener != null) listener.onState(state, message, code, fp, remainingMs);
        }
    }

    private Connection connection;
    private FrameLayout root;
    private PairingView pairing;
    private WorkspaceView workspace;
    private boolean foreground, showingWorkspace;
    private String state = "idle", notice = "";
    private List<LanClient.Peer> peers = Collections.emptyList();
    private long deadline;
    private final Runnable checkExpiry = this::checkExpiry;

    @Override protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        connection = (Connection) getLastNonConfigurationInstance();
        if (connection == null) connection = new Connection(this);
        WorkspaceWidgets ui = new WorkspaceWidgets(this);
        root = new FrameLayout(this);
        root.setBackgroundColor(ui.bg);
        root.setSaveFromParentEnabled(false);
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            root.setOnApplyWindowInsetsListener((v, insets) -> {
                Insets safe = insets.getInsets(WindowInsets.Type.systemBars()
                    | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                v.setPadding(safe.left, safe.top, safe.right, safe.bottom);
                return WindowInsets.CONSUMED;
            });
        } else {
            root.setFitsSystemWindows(true);
        }
        if (Build.VERSION.SDK_INT >= 33) {
            setRecentsScreenshotEnabled(false);
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                OnBackInvokedDispatcher.PRIORITY_DEFAULT, this::handleBack);
        }
        pairing = new PairingView(this, ui, ip -> {
            if (!foreground || !discovering() || !connection.client.probe(ip)) return false;
            notice = "";
            pairing.discover(notice, peers, connection.client::connect);
            return true;
        });
        root.addView(pairing);
        setContentView(root);
    }

    @Override public Object onRetainNonConfigurationInstance() {
        return connection;
    }

    @Override public void onConfigurationChanged(Configuration config) {
        super.onConfigurationChanged(config);
        root.requestApplyInsets();
        root.requestLayout();
    }

    @Override protected void onResume() {
        super.onResume();
        foreground = true;
        connection.listener = this;
        connection.client.start();
        root.setVisibility(View.VISIBLE);
    }

    @Override protected void onPause() {
        foreground = false;
        root.setVisibility(View.INVISIBLE);
        pairing.dismissHelp();
        maskWorkspace();
        root.removeCallbacks(checkExpiry);
        connection.listener = null;
        connection.client.stop();
        peers = Collections.emptyList();
        super.onPause();
    }

    @Override protected void onDestroy() {
        releaseWorkspace();
        if (!isChangingConfigurations()) connection.client.close();
        super.onDestroy();
    }

    @Override public void onPeers(List<LanClient.Peer> list) {
        if (!foreground) return;
        peers = list;
        if (discovering()) pairing.discover(notice, peers, connection.client::connect);
    }

    private boolean discovering() {
        return "idle".equals(state) || "closed".equals(state) || "error".equals(state);
    }

    @Override public void onState(String next, String message, String code, String fp, long remainingMs) {
        if (!foreground) return;
        state = next;
        root.removeCallbacks(checkExpiry);
        if (message == null) message = "";
        boolean checking = "pending".equals(state) || "confirmed".equals(state);
        if ("ready".equals(state) || "reconnecting".equals(state) || checking) {
            deadline = SystemClock.elapsedRealtime() + Math.max(0, remainingMs);
            if (checkExpiry()) return;
        }
        if ("ready".equals(state)) {
            pairing.clear();
            pairing.setVisibility(View.GONE);
            if (workspace == null) {
                workspace = new WorkspaceView(this, connection.client, connection.client::disconnect);
                root.addView(workspace, 0);
            }
            if (!showingWorkspace) {
                showingWorkspace = true;
                workspace.setVisibility(View.VISIBLE);
                workspace.resume();
            }
            return;
        }
        maskWorkspace();
        if (!"reconnecting".equals(state)) releaseWorkspace();
        if (discovering()) {
            notice = message;
            pairing.discover(notice, peers, connection.client::connect);
            return;
        }
        if (checking && (code == null || !code.matches("[0-9]{6}")
                || PairingView.fingerprint(fp).isEmpty())) {
            disconnectWithNotice("无法核对配对码或证书指纹，请重新连接。");
            return;
        }
        pairing.progress(state, message, code, fp, () -> {
            if (foreground && "pending".equals(state) && !checkExpiry()) connection.client.confirm(code, fp);
        }, connection.client::disconnect);
    }

    private boolean checkExpiry() {
        if (!foreground) return false;
        long delay = deadline - SystemClock.elapsedRealtime();
        if (delay > 0) {
            root.postDelayed(checkExpiry, delay);
            return false;
        }
        disconnectWithNotice("配对或授权已到期，请重新连接。");
        return true;
    }

    private void disconnectWithNotice(String reason) {
        connection.client.disconnect();
        notice = reason;
        pairing.discover(reason, peers, connection.client::connect);
    }

    private void maskWorkspace() {
        if (showingWorkspace) {
            showingWorkspace = false;
            getSystemService(InputMethodManager.class).hideSoftInputFromWindow(root.getWindowToken(), 0);
            workspace.setVisibility(View.INVISIBLE);
            workspace.pause();
        }
        pairing.setVisibility(View.VISIBLE);
    }

    private void releaseWorkspace() {
        if (workspace == null) return;
        workspace.close();
        root.removeView(workspace);
        workspace = null;
    }

    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (workspace != null) workspace.onActivityResult(request, result, data);
    }

    private void handleBack() {
        if (showingWorkspace && workspace.back()) return;
        if (!discovering()) connection.client.disconnect();
        else finish();
    }

    @Override public void onBackPressed() {
        handleBack();
    }
}
