package app.mindflow.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.graphics.Canvas;
import android.graphics.Paint;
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
import android.widget.ImageView;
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
    private View hero;
    private final Predicate<String> probe;
    private final Runnable account;
    private AlertDialog help;
    private String screen = "";

    PairingView(Activity activity, WorkspaceWidgets widgets, Predicate<String> probe, Runnable account) {
        super(activity);
        ui = widgets;
        this.probe = probe;
        this.account = account;
        setBackgroundColor(ui.bg);
        setFillViewport(true);
        setSaveFromParentEnabled(false);
        body = ui.box(true);
        ui.pad(body, 18, 18);
        addView(body, new FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT, Gravity.CENTER_HORIZONTAL));
    }

    @Override protected void onMeasure(int width, int height) {
        int margin = Math.max(0, (MeasureSpec.getSize(width) - ui.dp(520)) / 2);
        if (getPaddingLeft() != margin) setPadding(margin, 0, margin, 0);
        // On a short landscape display, keep both verification fields above the fold.
        if (hero != null) hero.setVisibility(MeasureSpec.getSize(height) < ui.dp(480) ? GONE : VISIBLE);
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

    private LinearLayout reset(String title) {
        dismissHelp();
        body.removeAllViews();
        nearby = null;
        scrollTo(0, 0);
        LinearLayout header = header(ui, title);
        add(body, header, 0);
        return header;
    }

    static LinearLayout header(WorkspaceWidgets ui, String title) {
        LinearLayout header = ui.box(false);
        ImageView logo = new ImageView(ui.activity);
        logo.setImageDrawable(ui.activity.getApplicationInfo().loadIcon(ui.activity.getPackageManager()));
        header.addView(logo, ui.dp(34), ui.dp(34));
        TextView brand = ui.text(title, 21, ui.fg, true);
        brand.setPadding(ui.dp(9), 0, 0, 0);
        header.addView(brand, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1));
        return header;
    }

    static String fingerprint(String fp) {
        if (fp == null || !fp.matches("[0-9a-f]{64}")) return "";
        return fp.substring(0, 12).toUpperCase(Locale.ROOT);
    }

    void discover(String message, List<LanClient.Peer> peers, Consumer<LanClient.Peer> connect) {
        String key = "home:" + message;
        if (!screen.equals(key)) {
            screen = key;
            reset("MindFlow").addView(ui.button("返回账号", false, account));
            add(body, hero = illustration(ui, true), 20);
            add(body, center("连接电脑", 28, ui.fg, true), 6);
            add(body, center("同一 Wi-Fi 下自动发现", 16, ui.muted, false), 5);
            if (!message.isEmpty()) {
                TextView warning = center(message, 15, ui.warning, false);
                warning.setAccessibilityLiveRegion(ACCESSIBILITY_LIVE_REGION_POLITE);
                add(body, warning, 12);
            }
            add(body, ui.text("附近的电脑", 18, ui.fg, true), 26);
            nearby = ui.box(true);
            add(body, nearby, 0);
            add(body, center("本机 · " + Build.MODEL, 15, ui.fg, true), 26);
            add(body, center("此页打开时，电脑也可以邀请这台手机", 14, ui.muted, false), 4);
            Button button = ui.button("找不到设备？", false, this::showHelp);
            button.setBackgroundResource(android.R.drawable.list_selector_background);
            button.setMinHeight(ui.dp(48));
            add(body, button, 8);
        }
        nearby.removeAllViews();
        if (peers.isEmpty()) {
            TextView hint = center("正在查找…\n请在电脑端打开「连接手机」并开启局域网发现", 15, ui.muted, false);
            hint.setBackground(ui.pill(ui.surface, 16));
            ui.pad(hint, 12, 22);
            add(nearby, hint, 10);
        }
        for (LanClient.Peer peer : peers) {
            LinearLayout card = ui.box(false);
            card.setBackground(ui.pill(ui.surface, 16));
            ui.pad(card, 14, 14);
            card.addView(illustration(ui, false), ui.dp(36), ui.dp(36));
            LinearLayout labels = ui.box(true);
            ui.pad(labels, 10, 0);
            labels.addView(ui.text(peer.name, 17, ui.fg, true));
            String shortId = fingerprint(peer.fp);
            if (shortId.isEmpty()) continue;
            shortId = shortId.substring(0, 6);
            TextView fp = ui.text("指纹 " + shortId, 14, ui.muted, false);
            fp.setTypeface(Typeface.MONOSPACE);
            add(labels, fp, 3);
            card.addView(labels, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1));
            Button button = ui.button("连接", true, () -> connect.accept(peer));
            button.setMinHeight(ui.dp(48));
            button.setContentDescription("连接 " + peer.name + " " + shortId);
            card.addView(button);
            add(nearby, card, 10);
        }
    }

    void progress(String state, String message, String code, String fp, Runnable confirm, Runnable cancel) {
        String key = state + ":" + code + ":" + fp + ":" + message;
        if (screen.equals(key)) return;
        screen = key;
        boolean pending = state.equals("pending");
        boolean confirmed = state.equals("confirmed");
        boolean retry = state.equals("reconnecting");
        reset(retry ? "MindFlow" : "首次配对");
        add(body, hero = illustration(ui, true), 16);
        add(body, center(pending ? "核对连接信息" : confirmed ? "已核对，等待电脑批准" : retry ? "正在重新连接" : "正在连接电脑", 24, ui.fg, true), 8);
        if (pending || confirmed) {
            LinearLayout check = ui.box(true);
            check.setBackground(ui.pill(ui.surface, 20));
            ui.pad(check, 14, 20);
            add(check, center("核对六位码", 16, ui.muted, true), 0);
            TextView digits = center(code.substring(0,3) + " " + code.substring(3), 40, ui.fg, true);
            digits.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
            digits.setAutoSizeTextTypeUniformWithConfiguration(18, 40, 1, android.util.TypedValue.COMPLEX_UNIT_SP);
            digits.setMaxLines(1);
            add(check, digits, 5);
            add(check, center("证书指纹前 12 位", 14, ui.muted, false), 14);
            TextView hash = center(fingerprint(fp), 20, ui.accent, true);
            hash.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
            add(check, hash, 3);
            add(body, check, 18);
            add(body, center(confirmed ? "请在电脑上核对以上两项并允许连接。"
                : "请与电脑核对六位码和指纹。\n有任何不同，请取消。", 15, ui.fg, false), 16);
            add(body, center("仅限所选画布 · 授权 15 分钟内自动重连", 14, ui.muted, false), 12);
        } else {
            add(body, center(message.isEmpty() ? "请保持手机与电脑在同一 Wi-Fi" : message, 16, ui.muted, false), 16);
        }
        body.addView(new View(getContext()), new LinearLayout.LayoutParams(1, ui.dp(22), 1));
        if (pending) {
            Button accept = ui.button("一致，确认连接", true, confirm);
            accept.setMinHeight(ui.dp(50));
            accept.setFilterTouchesWhenObscured(true);
            add(body, accept, 0);
        }
        Button button = ui.button(retry ? "断开连接" : "取消连接", false, cancel);
        button.setStateListAnimator(null);
        button.setElevation(0);
        button.setMinHeight(ui.dp(50));
        add(body, button, pending ? 10 : 0);
    }

    void clear() {
        dismissHelp();
        screen = "";
        hero = null;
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
            + "2. 在电脑上进入画布，打开「连接手机」，选择 Android 并开启「局域网发现」。\n\n"
            + "3. 保持此页打开，或在电脑上邀请这台手机。仍找不到时，请检查访客网络隔离、VPN 和防火墙。", 15, ui.fg, false), 0);
        add(panel, ui.text("电脑局域网 IP（可选）", 15, ui.fg, true), 18);
        EditText input = new EditText(getContext());
        input.setSingleLine();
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

    // Draw at the measured density rather than scaling a bitmap between phone and tablet.
    static View illustration(WorkspaceWidgets ui, boolean pair) {
        return new View(ui.activity) {
            final Paint pen = new Paint(Paint.ANTI_ALIAS_FLAG);
            @Override protected void onMeasure(int w, int h) {
                setMeasuredDimension(MeasureSpec.getSize(w), pair ? ui.dp(124) : MeasureSpec.getSize(h));
            }
            @Override protected void onDraw(Canvas c) {
                c.translate(getWidth()/2f, getHeight()/2f);
                float scale = Math.min(getHeight()/124f, getWidth()/200f);
                if (!pair) scale = getWidth()/102f;
                c.scale(scale, scale);
                pen.setStyle(Paint.Style.FILL);
                pen.setColor(ui.soft);
                if (pair) c.drawCircle(0, 0, 62, pen);
                c.translate(pair ? -46 : 0, 0);
                pen.setColor(ui.surface);
                c.drawRoundRect(-38,-25,38,23,5,5,pen);
                pen.setColor(pair ? ui.accent : ui.fg);
                pen.setStyle(Paint.Style.STROKE);
                pen.setStrokeCap(Paint.Cap.ROUND);
                pen.setStrokeWidth(pair ? 3.2f : 5);
                c.drawRoundRect(-38,-25,38,23,5,5,pen);
                c.drawLine(-46,29,46,29,pen);
                if (!pair) return;
                c.drawLine(-10,0,9,-9,pen);
                c.drawLine(-10,0,9,9,pen);
                pen.setStyle(Paint.Style.FILL);
                c.drawCircle(-10,0,5,pen);
                c.drawCircle(9,-9,4,pen);
                c.drawCircle(9,9,4,pen);
                for (int x=50; x<=80; x+=10) c.drawCircle(x,0,2.3f,pen);
                c.translate(110,0);
                pen.setColor(ui.surface);
                c.drawRoundRect(-19,-33,19,33,6,6,pen);
                pen.setStyle(Paint.Style.STROKE);
                pen.setColor(ui.accent);
                c.drawRoundRect(-19,-33,19,33,6,6,pen);
                c.drawLine(-5,26,5,26,pen);
            }
        };
    }
}
