package app.mindflow.mobile;

import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import org.json.JSONArray;
import org.json.JSONObject;
import java.util.function.BiConsumer;

import static android.view.ViewGroup.LayoutParams.MATCH_PARENT;
import static android.view.ViewGroup.LayoutParams.WRAP_CONTENT;
import static app.mindflow.mobile.WorkspaceProtocol.str;

/** Account sign-in and the server's current list of online, explicitly shared canvases. */
final class CloudView extends ScrollView {
    private final WorkspaceWidgets ui;
    private final CloudClient client;
    private final BiConsumer<String,Boolean> enter;
    private final Runnable nearby;
    private final LinearLayout body;
    private final Runnable poll = this::refresh;
    private LinearLayout list;
    private TextView notice;
    private ConnectionStyle style;
    private Button refresh, login, update;
    private String updateVersion = "";
    private EditText user, password;
    private String account = "", signature;
    private int generation, loginAttempt;
    private boolean active, loggingIn, loading;
    // Only the first non-empty result after launch or login can select a computer.
    private boolean autoEnter;

    CloudView(WorkspaceWidgets ui, CloudClient client, BiConsumer<String,Boolean> enter, Runnable nearby, boolean autoEnter) {
        super(ui.activity);
        this.ui = ui;
        this.client = client;
        this.enter = enter;
        this.nearby = nearby;
        this.autoEnter = autoEnter;
        setSaveFromParentEnabled(false);
        style = new ConnectionStyle(ui);
        setBackgroundColor(style.background);
        setFillViewport(true);
        body = ui.box(true);
        body.setFocusableInTouchMode(true);
        body.setDefaultFocusHighlightEnabled(false);
        ui.pad(body, 16, 10);
        addView(body, new FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT, Gravity.CENTER_HORIZONTAL));
    }

    @Override protected void onMeasure(int width, int height) {
        int margin = Math.max(0, (MeasureSpec.getSize(width) - ui.dp(464)) / 2);
        if (getPaddingLeft() != margin) setPadding(margin, 0, margin, 0);
        super.onMeasure(width, height);
    }

    private void add(View v, int top) {
        LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT);
        p.topMargin = ui.dp(top);
        body.addView(v, p);
    }

    boolean waitingForComputer() {
        return autoEnter;
    }

    void pause() {
        active = false;
        loading = false;
        generation++;
        client.cancelDirectory();
        removeCallbacks(poll);
        if (list != null) {
            list.removeAllViews();
            signature = null;
        }
    }

    void resume() {
        active = true;
        if (client.awaitingRestore(() -> { if (active) resume(); })) {
            if (body.getChildCount() == 0) {
                add(style.header(), 0);
                add(ui.text("正在恢复登录…", 14, style.muted, false), 18);
            }
            return;
        }
        String current = client.username();
        if (current.isEmpty()) {
            if (user == null) showLogin(account.isEmpty() ? "" : "登录已失效，请重新登录。");
            else setLoginBusy(loggingIn);
        } else {
            CloudDevice last = autoEnter ? client.preferredDevice() : null;
            if (last != null) {
                // Consume before entering. Back, a missing share, or a changed
                // identity must return to manual selection, even with one device.
                autoEnter = false;
                if (last != CloudDevice.MANUAL) {
                    enter.accept(last.id, false);
                    return;
                }
            }
            if (current.equals(account)) refresh();
            else loadDevices(reset(current));
        }
    }

    private LinearLayout reset(String username) {
        generation++;
        removeCallbacks(poll);
        loading = false;
        account = username;
        if (password != null) password.setText("");
        password = user = null;
        login = refresh = null;
        list = null;
        signature = null;
        body.removeAllViews();
        body.requestFocus();
        scrollTo(0, 0);
        LinearLayout header = style.header();
        add(header, 0);
        notice = ui.text("", 15, ui.warning, false);
        notice.setAccessibilityLiveRegion(ACCESSIBILITY_LIVE_REGION_POLITE);
        notice.setVisibility(GONE);
        return header;
    }

    private void message(String text, boolean warning) {
        notice.setTextColor(warning ? ui.warning : style.muted);
        notice.setText(text);
        notice.setVisibility(text.isEmpty() ? GONE : VISIBLE);
    }

    private void addLan() {
        Button lan = style.button("局域网连接", false, () -> {
            if (loggingIn) {
                loggingIn = false;
                loginAttempt++;
                client.logout(); // Invalidate the pending login before switching transports.
            }
            if (password != null) password.setText("");
            hideKeyboard();
            autoEnter = false;
            nearby.run();
        });
        ActionIcon.leading(lan, ActionIcon.Symbol.WIFI, style.ink);
        ActionIcon.centerLabel(lan);
        add(lan, 16);
        TextView hint = ui.text("无需登录，同一 Wi-Fi 下使用", 14, style.muted, false);
        hint.setGravity(Gravity.CENTER);
        add(hint, 3);
        update = style.link("检查更新", () -> AppUpdate.check(ui.activity));
        ActionIcon.leading(update, ActionIcon.Symbol.UPDATE, style.blue);
        updateBadge(updateVersion);
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT);
        params.gravity = Gravity.CENTER_HORIZONTAL;
        params.topMargin = ui.dp(8);
        body.addView(update, params);
    }

    void updateBadge(String version) {
        updateVersion = version;
        if (update != null) update.setText(version.isEmpty() ? "检查更新" : "发现新版本 " + version + " · 查看更新");
    }

    private EditText field(String label, int inputType) {
        EditText input = new EditText(getContext());
        input.setSingleLine();
        input.setInputType(inputType);
        input.setHint(label);
        style.field(input);
        input.setSaveEnabled(false);
        return input;
    }

    // Keep the active request, login fields and directory polling untouched.
    void refreshTheme() {
        boolean warning=notice!=null && notice.getCurrentTextColor()!=style.muted;
        style=new ConnectionStyle(ui);
        setBackgroundColor(style.background);
        if (body.getChildCount()==0) return;
        body.removeAllViews();
        LinearLayout header=style.header();
        add(header,0);
        if (notice==null) {
            add(ui.text("正在恢复登录…",14,style.muted,false),18);
            return;
        }
        notice.setTextColor(warning?ui.warning:style.muted);
        if (user!=null) {
            drawLogin();
        } else if (list!=null) {
            showDevices(account,header);
            WorkspaceWidgets.enable(refresh,!loading);
            if (signature!=null) {
                try {
                    JSONArray devices=new JSONArray(signature);
                    for (int i=0;i<devices.length();i++) addDevice(devices.optJSONObject(i));
                } catch (org.json.JSONException invalid) { signature=null; }
            }
        }
    }

    private void showLogin(String error) {
        reset("");
        drawLogin();
        message(error,true);
    }

    private void drawLogin() {
        add(style.title("登录 MindFlow", "使用在 Mac 上创建的账号登录。"), 18);
        add(ui.text("仅一台电脑在线时，将自动进入画布。", 14, style.secondary, false), 16);
        if (user==null) user = field("账号", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        else style.field(user);
        user.setAutofillHints(AUTOFILL_HINT_USERNAME);
        user.setImeOptions(EditorInfo.IME_ACTION_NEXT);
        add(user, 12);
        if (password==null) password = field("密码", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        else style.field(password);
        password.setAutofillHints(AUTOFILL_HINT_PASSWORD);
        password.setImeOptions(EditorInfo.IME_ACTION_DONE | EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING);
        password.setOnEditorActionListener((v, action, event) -> {
            if (action != EditorInfo.IME_ACTION_DONE) return false;
            submit();
            return true;
        });
        add(password, 10);
        add(notice, 10);
        login = style.button("登录", true, this::submit);
        add(login, 12);
        setLoginBusy(loggingIn);
        add(ui.text("账号连接时，中转服务可读取传输内容。", 14, style.muted, false), 10);
        addLan();
    }

    private void hideKeyboard() {
        getContext().getSystemService(InputMethodManager.class).hideSoftInputFromWindow(getWindowToken(), 0);
        clearFocus();
    }

    private void setLoginBusy(boolean busy) {
        user.setEnabled(!busy);
        password.setEnabled(!busy);
        WorkspaceWidgets.enable(login, !busy);
        login.setText(busy ? "正在登录…" : "登录");
    }

    private void submit() {
        if (!active || loggingIn || user == null) return;
        String name = user.getText().toString().trim();
        String secret = password.getText().toString();
        if (!name.matches("[a-zA-Z0-9_.-]{3,32}")) {
            message("账号为 3–32 位字母、数字或 _ - .", true);
            user.requestFocus();
            return;
        }
        if (!CloudClient.validPasswordLength(secret)) {
            message("密码长度应为 6–128 个字符。", true);
            password.requestFocus();
            return;
        }
        hideKeyboard();
        message("", false);
        autoEnter = true;
        loggingIn = true;
        setLoginBusy(true);
        int attempt = ++loginAttempt;
        client.login(name, secret, (result, error) -> {
            if (attempt != loginAttempt) return;
            loggingIn = false;
            if (!active || user == null) return;
            setLoginBusy(false);
            if (error != null || client.username().isEmpty()) {
                message(error != null ? error : "登录未完成，请重试。", true);
                return;
            }
            resume();
        });
    }

    private void showDevices(String name, LinearLayout header) {
        Button logout = style.link("退出账号", () -> {
            if (!active || !account.equals(name)) return;
            showLogin("");
            TextView status = ui.text("本机已退出，正在撤销服务端登录…", 15, style.muted, false);
            status.setAccessibilityLiveRegion(ACCESSIBILITY_LIVE_REGION_POLITE);
            LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT);
            params.topMargin = ui.dp(12);
            body.addView(status, 1, params);
            client.logout((value, error) -> {
                if (status.getParent() != body) return;
                status.setTextColor(error == null ? style.muted : ui.warning);
                status.setText(error == null ? "已退出账号，服务端登录已撤销。" : "本机已退出，但服务端撤销未确认。");
            });
        });
        ActionIcon.leading(logout, ActionIcon.Symbol.EXIT, style.blue);
        header.addView(logout);
        LinearLayout row = style.title("我的电脑", "同一账号 · " + name);
        refresh = style.link("刷新", this::refresh);
        ActionIcon.apply(refresh, ActionIcon.Symbol.REFRESH, "刷新电脑列表");
        row.addView(refresh);
        add(row, 18);
        add(notice, 12);
        add(list = ui.box(true), 8);
        add(ui.text("仅显示同账号的在线电脑。\n中转服务可读取传输内容。", 14, style.muted, false), 18);
        addLan();
    }

    private void refresh() {
        if (!active || list == null || loading) return;
        removeCallbacks(poll);
        if (!account.equals(client.username())) {
            showLogin("登录已失效，请重新登录。");
            return;
        }
        loadDevices(null);
    }

    private void loadDevices(LinearLayout header) {
        // CloudClient always posts to main. Start I/O before inflating the device UI.
        loading = true;
        int request = ++generation;
        client.listDevices(autoEnter, (result, error) -> {
            if (!active || request != generation) return;
            loading = false;
            WorkspaceWidgets.enable(refresh, true);
            if (!account.equals(client.username())) {
                showLogin("登录已失效，请重新登录。");
                return;
            }
            JSONArray devices = result == null ? null : result.optJSONArray("devices");
            if (error != null || devices == null) {
                signature = null;
                list.removeAllViews();
                message(error != null ? error : "暂时无法获取电脑列表，请刷新。", true);
            } else if (!devices.toString().equals(signature)) {
                if (autoEnter && devices.length() > 0) {
                    // Consume before navigating. Opening the workspace pauses this view.
                    autoEnter = false;
                    String only = devices.length() == 1 ? str(devices.optJSONObject(0), "id") : "";
                    if (!only.isEmpty()) {
                        enter.accept(only, false);
                        return;
                    }
                }
                signature = devices.toString();
                list.removeAllViews();
                for (int i = 0; i < devices.length(); i++) addDevice(devices.optJSONObject(i));
                if (list.getChildCount() == 0) {
                    message("正在等待电脑上线。请在 Mac 打开 MindFlow 并登录同一账号。"
                        + (autoEnter ? "仅一台上线时会自动进入。" : "列表会自动刷新。"), false);
                } else {
                    message("请选择要连接的电脑。", false);
                }
            }
            postDelayed(poll, 5000);
        });
        if (header != null) showDevices(account, header);
        WorkspaceWidgets.enable(refresh, false);
        if (signature == null) message("正在查找在线电脑…", false);
    }

    private void addDevice(JSONObject device) {
        String id = str(device, "id");
        if (id.isEmpty()) return;
        LinearLayout labels = ui.box(true);
        labels.addView(ui.text(str(device, "name"), 15, style.ink, true));
        labels.addView(ui.text("● 在线", 13, style.online, false));
        labels.addView(ui.text(str(device, "label"), 13, style.secondary, false));
        LinearLayout card = style.device(labels);
        Button open = style.link("进入", () -> {
            if (active && card.getParent() == list && account.equals(client.username())) enter.accept(id, true);
        });
        ActionIcon.apply(open, ActionIcon.Symbol.ENTER, "进入 " + str(device, "name"));
        card.addView(open);
        LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT);
        p.topMargin = ui.dp(10);
        list.addView(card, p);
    }
}
