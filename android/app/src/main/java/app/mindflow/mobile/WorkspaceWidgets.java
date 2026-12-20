package app.mindflow.mobile;

import android.app.Activity;
import android.content.res.Configuration;
import android.content.res.ColorStateList;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.InsetDrawable;
import android.graphics.drawable.RippleDrawable;
import android.text.Editable;
import android.text.InputFilter;
import android.text.InputType;
import android.text.TextWatcher;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.inputmethod.EditorInfo;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.time.DateTimeException;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZonedDateTime;
import java.time.format.DateTimeFormatter;
import java.util.Locale;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.function.Consumer;

import static app.mindflow.mobile.WorkspaceProtocol.*;

final class WorkspaceWidgets {
    final Activity activity;
    final int bg, surface, fg, muted, accent, soft, warning, bubble;
    final boolean dark;

    WorkspaceWidgets(Activity activity) {
        this.activity = activity;
        dark = (activity.getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK)
            == Configuration.UI_MODE_NIGHT_YES;
        bg = dark ? 0xff101521 : 0xfff6f8fd;
        surface = dark ? 0xff1d2638 : 0xffffffff;
        fg = dark ? 0xffedf2ff : 0xff18233a;
        muted = dark ? 0xffbac7dc : 0xff53627c;
        accent = dark ? 0xff92baff : 0xff2154c5;
        soft = dark ? 0xff263c62 : 0xffe6eeff;
        warning = dark ? 0xffffb59f : 0xffaa3724;
        bubble = 0xff245cd4;
    }

    int dp(int n) { return Math.round(activity.getResources().getDisplayMetrics().density*n); }

    GradientDrawable pill(int color, int radius) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(color);
        d.setCornerRadius(dp(radius));
        return d;
    }

    void pad(View view, int horizontal, int vertical) {
        view.setPadding(dp(horizontal),dp(vertical),dp(horizontal),dp(vertical));
    }

    LinearLayout box(boolean vertical) {
        LinearLayout row = new LinearLayout(activity);
        row.setOrientation(vertical ? LinearLayout.VERTICAL : LinearLayout.HORIZONTAL);
        if (!vertical) row.setGravity(Gravity.CENTER_VERTICAL);
        return row;
    }

    TextView text(String value, int sp, int color, boolean bold) {
        TextView v = new TextView(activity);
        v.setText(value);
        v.setTextColor(color);
        v.setTextSize(sp);
        if (bold) v.setTypeface(Typeface.DEFAULT_BOLD);
        return v;
    }

    TextView line(String value,int sp,int color,boolean bold) {
        TextView label=text(value,sp,color,bold);
        label.setSingleLine();
        label.setEllipsize(android.text.TextUtils.TruncateAt.END);
        return label;
    }

    private static final DateTimeFormatter CLOCK=DateTimeFormatter.ofPattern("HH:mm",Locale.ROOT);
    private static final DateTimeFormatter DATE=DateTimeFormatter.ofPattern("MM-dd HH:mm",Locale.ROOT);
    private static final DateTimeFormatter YEAR=DateTimeFormatter.ofPattern("yyyy-MM-dd",Locale.ROOT);

    static String activityTime(JSONObject node) {
        String raw=str(node,"lastActivityAt");
        if (raw.isEmpty()) return "";
        try {
            ZoneId zone=ZoneId.systemDefault();
            ZonedDateTime when=Instant.parse(raw).atZone(zone), now=ZonedDateTime.now(zone);
            if (when.getYear()!=now.getYear()) return YEAR.format(when);
            return (when.getDayOfYear()==now.getDayOfYear()?CLOCK:DATE).format(when);
        } catch (DateTimeException invalid) { return ""; }
    }

    static String taskStatus(MindMapLayout.Card card) {
        if (!card.terminal() && card.node.optBoolean("blocked")) return "需处理";
        return card.status();
    }

    int statusColor(MindMapLayout.Card card) {
        if ("failed".equals(card.state) || "blocked".equals(card.state)) return warning;
        if (card.terminal()) return muted;
        if (card.node.optBoolean("blocked")) return warning;
        if (card.pending || card.node.optBoolean("sessionBlocked") || "paused".equals(card.state))
            return dark?0xffffcf79:0xff985100;
        if (busy(card.state) || card.activeBelow) return accent;
        if ("done".equals(card.state)) return dark?0xff6eddb9:0xff08765a;
        return muted;
    }

    static boolean queueIssue(JSONObject node) {
        return node.optBoolean("queueFailed") || node.optBoolean("queuePaused");
    }

    static String queueLabel(JSONObject node) {
        int count=Math.max(0,node.optInt("queueCount"));
        String suffix=count>0?" · "+count:"";
        if (node.optBoolean("queueFailed")) return "队列失败"+suffix;
        if (node.optBoolean("queuePaused")) return "队列暂停"+suffix;
        return count>0?"待发 "+count:"";
    }

    LinearLayout details(String name,String time) {
        LinearLayout row=box(false);
        row.addView(line(name,12,muted,false),grow());
        if (!time.isEmpty()) row.addView(line(time,12,muted,false));
        return row;
    }

    void style(Button b, boolean primary) {
        b.setTextColor(primary ? 0xffffffff : accent);
        b.setBackground(primary?pill(bubble,14):new InsetDrawable(pill(soft,11),dp(3),dp(2),dp(3),dp(2)));
        pad(b,13,7);
    }

    Button button(String title, boolean primary, Runnable click) {
        Button b = new Button(activity);
        // Keep adjacent controls visually separate without shrinking their touch targets.
        b.setStateListAnimator(null);
        b.setElevation(0);
        b.setForeground(new RippleDrawable(ColorStateList.valueOf(dark?0x28ffffff:0x202454cd),null,pill(0xffffffff,11)));
        b.setAllCaps(false);
        b.setText(title);
        b.setTextSize(14);
        b.setMinWidth(0);
        b.setMinimumWidth(0);
        b.setMinHeight(dp(44));
        style(b,primary);
        b.setOnClickListener(v->click.run());
        return b;
    }

    static void enable(View b, boolean enabled) {
        b.setEnabled(enabled);
        b.setAlpha(enabled ? 1f : .48f);
    }

    EditText editor(String hint, Runnable changed) {
        EditText input = new EditText(activity);
        input.setHint(hint);
        input.setTextColor(fg);
        input.setHintTextColor(muted);
        input.setTextSize(16);
        input.setBackground(pill(bg,14));
        input.setMinHeight(dp(46));
        input.setMaxLines(4);
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE |
            InputType.TYPE_TEXT_FLAG_CAP_SENTENCES);
        input.setImeOptions(EditorInfo.IME_FLAG_NO_EXTRACT_UI | EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING);
        input.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
        input.setSaveEnabled(false);
        input.setFilters(new InputFilter[]{new InputFilter.LengthFilter(12000)});
        pad(input,12,10);
        input.addTextChangedListener(new TextWatcher() {
            public void beforeTextChanged(CharSequence s,int start,int count,int after) {}
            public void onTextChanged(CharSequence s,int start,int before,int count) {}
            public void afterTextChanged(Editable e) { changed.run(); }
        });
        return input;
    }

    static LinearLayout.LayoutParams grow() {
        return new LinearLayout.LayoutParams(0,ViewGroup.LayoutParams.WRAP_CONTENT,1);
    }

    /** Kept alive across identical polls so selections and composing text survive. */
    LinearLayout form(JSONObject pending, boolean direct, Consumer<String> submit) {
        LinearLayout form = box(true);
        pad(form,12,8);
        JSONArray questions = array(pending,"questions");
        List<Answer> answers = new ArrayList<>();
        Button send = button("提交答复",true,()-> {
            List<String> parts = new ArrayList<>();
            for (Answer a : answers) {
                String body = a.value();
                if (body.isEmpty()) return;
                parts.add("> "+a.title+"\n\n"+body);
            }
            submit.accept(String.join("\n\n",parts));
        });
        Runnable changed = () -> {
            boolean complete = answers.size()==questions.length() && !answers.isEmpty();
            for (Answer a : answers) complete &= !a.value().isEmpty();
            enable(send,complete);
        };
        for (int i=0; i<questions.length(); i++) {
            JSONObject q = questions.optJSONObject(i);
            if (q != null) answers.add(new Answer(form,q,direct,changed));
        }
        form.addView(send);
        changed.run();
        return form;
    }

    private final class Answer {
        final String title;
        final boolean multi;
        final List<Button> options = new ArrayList<>();
        final LinkedHashSet<Integer> selected = new LinkedHashSet<>();
        final EditText custom;

        Answer(LinearLayout form, JSONObject q, boolean direct, Runnable changed) {
            title = str(q,"title");
            multi = !direct && q.optBoolean("multiSelect");
            TextView heading = text(title,16,fg,true);
            pad(heading,0,5);
            form.addView(heading);
            custom = direct ? null : editor("自定义回复",()-> {
                if (!multi) selected.clear();
                update(changed);
            });
            JSONArray choices = array(q,"options");
            for (int i=0; i<choices.length(); i++) {
                int index = i;
                Button option = button(str(choices.optJSONObject(i),"label"),false,()->{
                    if (!multi) {
                        selected.clear();
                        if (custom!=null) custom.setText("");
                    }
                    if (!selected.add(index)) selected.remove(index);
                    update(changed);
                });
                options.add(option);
                LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(-1,-2);
                params.bottomMargin=dp(5);
                form.addView(option,params);
            }
            if (custom!=null) form.addView(custom);
        }

        void update(Runnable changed) {
            for (int i=0; i<options.size(); i++) {
                Button b=options.get(i);
                b.setSelected(selected.contains(i));
                style(b,b.isSelected());
            }
            changed.run();
        }

        String value() {
            List<String> values = new ArrayList<>();
            for (int i : selected) values.add(options.get(i).getText().toString());
            String extra = custom==null ? "" : custom.getText().toString().trim();
            if (!extra.isEmpty()) values.add(extra);
            return String.join("、",values);
        }
    }
}
