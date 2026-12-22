package app.mindflow.mobile;

import android.app.Activity;
import android.content.Intent;
import android.content.res.Configuration;
import android.graphics.Color;
import android.graphics.Insets;
import android.graphics.drawable.ColorDrawable;
import android.os.Build;
import android.os.Bundle;
import android.os.SystemClock;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.inputmethod.InputMethodManager;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.window.OnBackInvokedDispatcher;
import java.util.Collections;
import java.util.List;

public final class MainActivity extends Activity implements LanClient.Listener {
    // Retain only the application-scoped client on configuration changes. Never
    // parcel a cookie, pairing code, message or download into the saved state.
    private static final class Connection implements LanClient.Listener {
        final LanClient client;
        final AppUpdate updates;
        LanClient.Listener listener;
        boolean lan;

        Connection(Activity activity, Bundle saved) {
            updates = new AppUpdate(activity, saved);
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
    private PreviewCleanup cleanup;
    private FrameLayout root;
    private WorkspaceWidgets ui;
    private final ColorDrawable navigationSurface = new ColorDrawable();
    private int safeBottom, gestureAllowance, sharedGap;
    private PairingView pairing;
    private CloudClient cloud;
    private CloudView account;
    private int workspaceGeneration;
    private WorkspaceView workspace;
    private boolean foreground, showingWorkspace;
    private String state = "idle", notice = "";
    private List<LanClient.Peer> peers = Collections.emptyList();
    private long deadline;
    private final Runnable checkExpiry = this::checkExpiry;

    @Override protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        cleanup=new PreviewCleanup(this);
        cleanup.run();
        // Overlap encrypted grant restoration with the rest of activity creation.
        cloud = new CloudClient(getApplicationContext());
        connection = (Connection) getLastNonConfigurationInstance();
        if (connection == null) connection = new Connection(this, saved);
        ui = new WorkspaceWidgets(this);
        AppTheme.apply(this,ui.dark);
        root = new FrameLayout(this);
        root.setBackgroundColor(ui.bg);
        root.setSaveFromParentEnabled(false);
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            root.setOnApplyWindowInsetsListener((v, insets) -> {
                Insets safe = insets.getInsets(WindowInsets.Type.systemBars()
                    | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                safeBottom = safe.bottom;
                int nav = insets.getInsets(WindowInsets.Type.navigationBars()).bottom;
                boolean gesture = nav > 0 && !insets.isVisible(WindowInsets.Type.ime())
                    && insets.getInsets(WindowInsets.Type.tappableElement()).bottom == 0;
                // Only count existing spacing towards the gesture inset. Keep
                // at least 16dp clear even when a container has large margins.
                gestureAllowance = gesture ? Math.max(0, nav - Math.max(ui.dp(16),
                    insets.getInsets(WindowInsets.Type.displayCutout()).bottom)) : 0;
                v.setPadding(safe.left, safe.top, safe.right, safeBottom - Math.min(gestureAllowance, sharedGap));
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
        account = new CloudView(ui, cloud, this::enterCloud, this::openLan,
            saved == null || saved.getBoolean("waitingForComputer"));
        root.addView(account);
        account.setVisibility(connection.lan ? View.GONE : View.VISIBLE);
        setContentView(root);
        applySystemBars(ui);
        if (Build.VERSION.SDK_INT >= 30) root.getOverlay().add(navigationSurface);
        root.getViewTreeObserver().addOnGlobalLayoutListener(() -> syncNavigationSurface(ui.bg));
    }

    // Follow only full-width containers at the bottom edge. Never pick up a
    // scrolling row, a rounded input or a floating button as the page surface.
    @SuppressWarnings("deprecation")
    private void syncNavigationSurface(int color) {
        View page = root;
        sharedGap = 0;
        while (page != null) {
            if (page.getBackground() instanceof ColorDrawable && page.getBackground().getAlpha() == 255) {
                color = ((ColorDrawable)page.getBackground()).getColor();
            }
            if (!(page instanceof LinearLayout || page instanceof FrameLayout)
                || page instanceof android.widget.ScrollView) break;
            ViewGroup group = (ViewGroup)page;
            int bottom = group.getHeight() - group.getPaddingBottom();
            page = null;
            if (group != root && group.getPaddingBottom() > 0) {
                sharedGap = group.getPaddingBottom();
                break;
            }
            for (int i = group.getChildCount() - 1; i >= 0; i--) {
                View child = group.getChildAt(i);
                if (child.getVisibility() != View.VISIBLE || child.getHeight() == 0) continue;
                ViewGroup.LayoutParams params = child.getLayoutParams();
                if (params.width != ViewGroup.LayoutParams.MATCH_PARENT) break;
                if (child.getBottom() == bottom) page = child;
                else if (params instanceof ViewGroup.MarginLayoutParams) {
                    int margin = ((ViewGroup.MarginLayoutParams)params).bottomMargin;
                    sharedGap = Math.max(0, Math.min(margin, bottom - child.getBottom()));
                }
                break;
            }
        }
        if (Build.VERSION.SDK_INT < 30) {
            if (getWindow().getNavigationBarColor() != color) getWindow().setNavigationBarColor(color);
            return;
        }
        int padding = safeBottom - Math.min(gestureAllowance, sharedGap);
        if (padding != root.getPaddingBottom())
            root.setPadding(root.getPaddingLeft(), root.getPaddingTop(), root.getPaddingRight(), padding);
        if (navigationSurface.getColor() != color) navigationSurface.setColor(color);
        navigationSurface.setBounds(0, root.getHeight() - padding, root.getWidth(), root.getHeight());
    }

    @SuppressWarnings("deprecation")
    private void applySystemBars(WorkspaceWidgets ui) {
        // Match the actual root surface even when the window inherited a light theme.
        if (Build.VERSION.SDK_INT < 35) {
            getWindow().setStatusBarColor(ui.bg);
            getWindow().setNavigationBarColor(Build.VERSION.SDK_INT >= 30 ? Color.TRANSPARENT : ui.bg);
        }
        if (Build.VERSION.SDK_INT >= 30) {
            // The root already paints the inset. A theme-derived three-button
            // scrim can otherwise put pale navigation icons on pale gray.
            getWindow().setNavigationBarContrastEnforced(false);
            int mask = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
            getWindow().getInsetsController().setSystemBarsAppearance(ui.dark ? 0 : mask, mask);
        } else {
            View decor = getWindow().getDecorView();
            int mask = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
            int flags = decor.getSystemUiVisibility();
            decor.setSystemUiVisibility(ui.dark ? flags & ~mask : flags | mask);
        }
    }

    @Override protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        updates().save(out);
        out.putBoolean("waitingForComputer", account.waitingForComputer());
    }

    @Override public Object onRetainNonConfigurationInstance() {
        return connection;
    }

    void refreshTheme() {
        boolean dark=AppTheme.dark(this);
        if (ui==null) return;
        if (dark==ui.dark) {
            applySystemBars(ui);
            return;
        }
        ui.palette(dark);
        AppTheme.apply(this,dark);
        root.setBackgroundColor(ui.bg);
        applySystemBars(ui);
        account.refreshTheme();
        if (pairing!=null) pairing.refreshTheme(dark);
        if (workspace!=null) workspace.refreshTheme(dark);
        syncNavigationSurface(ui.bg);
    }

    @Override public void onConfigurationChanged(Configuration config) {
        super.onConfigurationChanged(config);
        refreshTheme();
        root.requestApplyInsets();
        root.requestLayout();
    }

    @Override protected void onResume() {
        super.onResume();
        foreground = true;
        if (connection.lan) openLan();
        else if (workspace == null) account.resume();
        else if (cloud.username().isEmpty()) leaveCloud();
        else showWorkspace();
        root.setVisibility(View.VISIBLE);
        updates().resume(this);
    }

    @Override protected void onPause() {
        updates().pause(this);
        foreground = false;
        root.setVisibility(View.INVISIBLE);
        account.pause();
        if (pairing != null) pairing.dismissHelp();
        maskWorkspace();
        root.removeCallbacks(checkExpiry);
        connection.listener = null;
        connection.client.stop();
        peers = Collections.emptyList();
        super.onPause();
    }

    @Override protected void onDestroy() {
        releaseWorkspace();
        cloud.close();
        if (!isChangingConfigurations()) {
            updates().cancel();
            connection.client.close();
        }
        cleanup.stop();
        super.onDestroy();
    }

    private void createPairing() {
        pairing = new PairingView(this, new WorkspaceWidgets(this), ip -> {
            if (!foreground || !connection.lan || !discovering() || !connection.client.probe(ip)) return false;
            notice = "";
            pairing.discover(notice, peers, connection.client::connect);
            return true;
        }, this::leaveLan);
        root.addView(pairing);
    }

    private void openLan() {
        if (!foreground || (!connection.lan && workspace != null)) return;
        account.pause();
        account.setVisibility(View.GONE);
        if (pairing == null) createPairing();
        pairing.setVisibility(View.VISIBLE);
        connection.lan = true;
        connection.listener = this;
        connection.client.start();
    }

    private void leaveLan() {
        if (!connection.lan || !discovering()) return;
        connection.listener = null;
        connection.client.stop();
        connection.lan = false;
        peers = Collections.emptyList();
        pairing.clear();
        pairing.setVisibility(View.GONE);
        account.setVisibility(View.VISIBLE);
        account.resume();
    }

    private void enterCloud(String deviceId, boolean explicit) {
        if (!foreground || connection.lan || workspace != null || !cloud.enterWorkspace(deviceId, explicit)) return;
        account.pause();
        account.setVisibility(View.GONE);
        int generation = ++workspaceGeneration;
        workspace = new WorkspaceView(this, cloud, () -> {
            if (generation == workspaceGeneration) leaveCloud();
        });
        root.addView(workspace, 0);
        showWorkspace();
    }

    private void leaveCloud() {
        maskWorkspace();
        releaseWorkspace();
        cloud.select("");
        account.setVisibility(View.VISIBLE);
        if (foreground) account.resume();
    }

    private void showWorkspace() {
        if (showingWorkspace) return;
        showingWorkspace = true;
        workspace.setVisibility(View.VISIBLE);
        workspace.resume();
    }

    @Override public void onPeers(List<LanClient.Peer> list) {
        if (!foreground || !connection.lan) return;
        peers = list;
        if (discovering()) pairing.discover(notice, peers, connection.client::connect);
    }

    private boolean discovering() {
        return "idle".equals(state) || "closed".equals(state) || "error".equals(state);
    }

    @Override public void onState(String next, String message, String code, String fp, long remainingMs) {
        if (!foreground || !connection.lan) return;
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
            showWorkspace();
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
        if (connection.lan) pairing.setVisibility(View.VISIBLE);
    }

    private void releaseWorkspace() {
        if (workspace == null) return;
        workspaceGeneration++;
        workspace.close();
        cleanup.sweep();
        root.removeView(workspace);
        workspace = null;
    }

    AppUpdate updates() { return connection.updates; }
    void updateBadge(String version) { account.updateBadge(version); }

    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (updates().result(request)) return;
        if (workspace != null) workspace.onActivityResult(request, result, data);
    }

    private void handleBack() {
        if (showingWorkspace && workspace.back()) return;
        if (connection.lan) {
            if (discovering()) leaveLan();
            else connection.client.disconnect();
        } else if (workspace != null) leaveCloud();
        else finish();
    }

    @Override public void onBackPressed() {
        handleBack();
    }
}
