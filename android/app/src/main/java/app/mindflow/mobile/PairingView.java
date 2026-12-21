package app.mindflow.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.graphics.Typeface;
import android.os.Build;
import android.text.InputFilter;
import android.text.method.DigitsKeyListener;
import android.view.Gravity;
import android.view.inputmethod.EditorInfo;
import android.widget.EditText;
import android.view.View;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import java.util.List;
import java.util.Locale;
import java.util.function.Consumer;
import java.util.function.Predicate;

import static android.view.ViewGroup.LayoutParams.MATCH_PARENT;
import static android.view.ViewGroup.LayoutParams.WRAP_CONTENT;

/** No connection credentials or chat data are saved in the view hierarchy. */
final class PairingView extends ScrollView {
    private final WorkspaceWidgets ui;
    private final LinearLayout body;
    private LinearLayout nearby;
    private ConnectionStyle style;
    private Runnable redraw;
    private final Predicate<String> probe;
    private final Runnable account;
    private AlertDialog help;
    private String screen = "";

    PairingView(Activity activity, WorkspaceWidgets widgets, Predicate<String> probe, Runnable account) {
        super(activity);
        ui = widgets;
        this.probe = probe;
        this.account = account;
        style = new ConnectionStyle(ui);
        setBackgroundColor(style.background);
        setFillViewport(true);
        setSaveFromParentEnabled(false);
        body = ui.box(true);
        ui.pad(body, 16, 10);
        addView(body, new FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT, Gravity.CENTER_HORIZONTAL));
    }

    @Override protected void onMeasure(int width, int height) {
        int margin = Math.max(0, (MeasureSpec.getSize(width) - ui.dp(464)) / 2);
        if (getPaddingLeft() != margin) setPadding(margin, 0, margin, 0);
        super.onMeasure(width, height);
    }

    private void add(LinearLayout parent, View child, int gap) {
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT);
        params.topMargin = ui.dp(gap);
        parent.addView(child, params);
    }

    private TextView center(String value, int size, int color, boolean bold) {
        TextView label = ui.text(value, size, color, bold);
        label.setGravity(Gravity.CENTER);
        return label;
    }

    private LinearLayout reset() {
        dismissHelp();
        body.removeAllViews();
        nearby = null;
        scrollTo(0, 0);
        LinearLayout header = style.header();
        add(body, header, 0);
        return header;
    }

    static String fingerprint(String fp) {
        if (fp == null || !fp.matches("[0-9a-f]{64}")) return "";
        return fp.substring(0, 12).toUpperCase(Locale.ROOT);
    }

    void refreshTheme(boolean dark) {
        ui.palette(dark);
        style=new ConnectionStyle(ui);
        setBackgroundColor(style.background);
        screen="";
        if (redraw!=null) redraw.run();
    }

    void discover(String message, List<LanClient.Peer> peers, Consumer<LanClient.Peer> connect) {
        redraw=()->discover(message,peers,connect);
        String key = "home:" + message;
        if (!screen.equals(key)) {
            screen = key;
            Button back = style.link("返回账号", account);
            reset().addView(ActionIcon.apply(back, ActionIcon.Symbol.BACK), 0);
            add(body, style.title("连接电脑", "同一 Wi-Fi 下自动发现"), 18);
            if (!message.isEmpty()) {
                TextView warning = center(message, 15, ui.warning, false);
                warning.setAccessibilityLiveRegion(ACCESSIBILITY_LIVE_REGION_POLITE);
                add(body, warning, 12);
            }
            add(body, ui.text("附近的电脑", 15, style.ink, true), 26);
            nearby = ui.box(true);
            add(body, nearby, 0);
            add(body, center("本机 · " + Build.MODEL, 15, style.ink, true), 26);
            add(body, center("此页打开时，电脑也可以邀请这台手机", 14, style.muted, false), 4);
            Button button = style.link("找不到设备？", this::showHelp);
            ActionIcon.leading(button, ActionIcon.Symbol.HELP, style.blue);
            LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT);
            params.gravity = Gravity.CENTER_HORIZONTAL;
            params.topMargin = ui.dp(8);
            body.addView(button, params);
        }
        nearby.removeAllViews();
        if (peers.isEmpty()) {
            TextView hint = center("正在查找…\n在电脑上打开「账号和设备」\n选择「Android 局域网」并开启发现", 14, style.muted, false);
            style.card(hint);
            ui.pad(hint, 12, 22);
            add(nearby, hint, 10);
        }
        for (LanClient.Peer peer : peers) {
            LinearLayout labels = ui.box(true);
            labels.addView(ui.text(peer.name, 15, style.ink, true));
            String shortId = fingerprint(peer.fp);
            if (shortId.isEmpty()) continue;
            shortId = shortId.substring(0, 6);
            TextView fp = ui.text("指纹 " + shortId, 14, style.muted, false);
            fp.setTypeface(Typeface.MONOSPACE);
            add(labels, fp, 3);
            LinearLayout card = style.device(labels);
            Button button = style.link("连接", () -> connect.accept(peer));
            ActionIcon.leading(button, ActionIcon.Symbol.ENTER, style.blue);
            button.setContentDescription("连接 " + peer.name + " " + shortId);
            card.addView(button);
            add(nearby, card, 10);
        }
    }

    void progress(String state, String message, String code, String fp, Runnable confirm, Runnable cancel) {
        String key = state + ":" + code + ":" + fp + ":" + message;
        if (screen.equals(key)) return;
        screen = key;
        redraw=()->progress(state,message,code,fp,confirm,cancel);
        boolean pending = state.equals("pending");
        boolean confirmed = state.equals("confirmed");
        boolean retry = state.equals("reconnecting");
        reset();
        add(body, center(pending ? "首次配对 · 核对连接信息" : confirmed ? "已核对，等待电脑批准" : retry ? "正在重新连接" : "正在连接电脑", 19, style.ink, true), 20);
        if (pending || confirmed) {
            LinearLayout check = ui.box(true);
            style.card(check);
            ui.pad(check, 14, 20);
            add(check, center("核对六位码", 16, style.muted, true), 0);
            TextView digits = center(code.substring(0,3) + " " + code.substring(3), 36, style.ink, true);
            digits.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
            digits.setAutoSizeTextTypeUniformWithConfiguration(18, 36, 1, android.util.TypedValue.COMPLEX_UNIT_SP);
            digits.setLetterSpacing(.09f);
            digits.setMaxLines(1);
            add(check, digits, 5);
            add(check, center("证书指纹前 12 位", 14, style.muted, false), 14);
            TextView hash = center(fingerprint(fp), 16, style.blue, true);
            hash.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
            hash.setLetterSpacing(.045f);
            hash.setAutoSizeTextTypeUniformWithConfiguration(12, 16, 1, android.util.TypedValue.COMPLEX_UNIT_SP);
            hash.setMaxLines(1);
            add(check, hash, 3);
            add(body, check, 18);
            add(body, center(confirmed ? "请在电脑上核对以上两项并允许连接。"
                : "请与电脑核对六位码和指纹。\n有任何不同，请取消。", 15, style.ink, false), 16);
            add(body, center("仅限所选画布 · 授权 15 分钟内自动重连", 14, style.muted, false), 12);
        } else {
            add(body, center(message.isEmpty() ? "请保持手机与电脑在同一 Wi-Fi" : message, 16, style.muted, false), 16);
        }
        body.addView(new View(getContext()), new LinearLayout.LayoutParams(1, ui.dp(22), 1));
        if (pending) {
            Button accept = style.button("一致，确认连接", true, confirm);
            accept.setMinHeight(ui.dp(50));
            accept.setFilterTouchesWhenObscured(true);
            add(body, accept, 0);
        }
        Button button = style.button(retry ? "断开连接" : "取消连接", false, cancel);
        button.setMinHeight(ui.dp(50));
        add(body, button, pending ? 10 : 0);
    }

    void clear() {
        redraw=null;
        dismissHelp();
        screen = "";
        nearby = null;
        body.removeAllViews();
    }

    void dismissHelp() {
        if (help != null) help.dismiss();
        help = null;
    }

    private void showHelp() {
        ScrollView scroll = new ScrollView(getContext());
        LinearLayout panel = ui.box(true);
        scroll.addView(panel);
        ui.pad(panel, 24, 12);
        add(panel, ui.text("1. 手机与电脑连接同一受信任的 Wi-Fi。\n\n"
            + "2. 在电脑上进入画布，打开「账号和设备」，选择「Android 局域网」并开启「局域网发现」。\n\n"
            + "3. 保持此页打开，或在电脑上邀请这台手机。仍找不到时，请检查访客网络隔离、VPN 和防火墙。", 15, style.ink, false), 0);
        add(panel, ui.text("电脑局域网 IP（可选）", 15, style.ink, true), 18);
        EditText input = new EditText(getContext());
        input.setSingleLine();
        style.field(input);
        input.setHint("例如 192.168.1.10");
        input.setKeyListener(DigitsKeyListener.getInstance("0123456789."));
        input.setFilters(new InputFilter[]{new InputFilter.LengthFilter(15)});
        input.setImeOptions(EditorInfo.IME_ACTION_SEARCH | EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING);
        input.setImportantForAutofill(IMPORTANT_FOR_AUTOFILL_NO);
        input.setSaveEnabled(false);
        add(panel, input, 4);
        TextView error = ui.text("", 14, ui.warning, false);
        error.setAccessibilityLiveRegion(ACCESSIBILITY_LIVE_REGION_POLITE);
        error.setVisibility(GONE);
        add(panel, error, 4);
        help = new AlertDialog.Builder(getContext()).setTitle("找不到设备？")
            .setView(scroll).setNegativeButton("关闭", null).setPositiveButton("查找电脑", null).show();
        Button find = help.getButton(AlertDialog.BUTTON_POSITIVE);
        find.setOnClickListener(v -> {
            if (probe.test(input.getText().toString())) {
                dismissHelp();
                android.widget.Toast.makeText(getContext(), "正在查找电脑…", android.widget.Toast.LENGTH_SHORT).show();
            } else {
                error.setText("当前 Wi-Fi 不可用或地址无效，请核对电脑的局域网 IP。");
                error.setVisibility(VISIBLE);
                scroll.post(() -> scroll.fullScroll(FOCUS_DOWN));
            }
        });
        input.setOnEditorActionListener((v, action, event) -> {
            if (action != EditorInfo.IME_ACTION_SEARCH) return false;
            find.performClick();
            return true;
        });
    }
}
