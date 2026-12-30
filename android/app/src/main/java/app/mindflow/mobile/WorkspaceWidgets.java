package app.mindflow.mobile;

import android.app.Activity;
import android.content.res.ColorStateList;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.InsetDrawable;
import android.graphics.drawable.RippleDrawable;
import android.graphics.drawable.ShapeDrawable;
import android.graphics.drawable.StateListDrawable;
import android.graphics.drawable.shapes.PathShape;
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
    int bg, surface, fg, muted, accent, soft, warning, bubble, recessed, border;
    boolean dark;

    WorkspaceWidgets(Activity activity) {
        this.activity = activity;
        palette(AppTheme.dark(activity));
    }

    void palette(boolean dark) {
        this.dark=dark;
        // Match the inspector palette in mindflow-ui/theme.css.
        bg = dark ? 0xff070708 : 0xfff7f7f8;
        surface = dark ? 0xff131317 : 0xffffffff;
        recessed = dark ? 0xff1e1e23 : 0xfff2f2f4;
        border = dark ? 0x1cffffff : 0x1c0a0a0c;
        fg = dark ? 0xffffffff : 0xff0a0a0c;
        muted = dark ? 0xff96979f : 0xff696971;
        accent = dark ? 0xff9ec1ff : 0xff205ea5;
        soft = dark ? 0xff202f48 : 0xffe8f0f9;
        warning = dark ? 0xffff8a8a : 0xffb03131;
        bubble = dark ? 0xff2f71e3 : 0xff2f75c3;
    }

    int dp(int n) { return Math.round(activity.getResources().getDisplayMetrics().density*n); }

    GradientDrawable pill(int color, int radius) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(color);
        d.setCornerRadius(dp(radius));
        return d;
    }

    GradientDrawable outlined(int color,int radius) {
        GradientDrawable d=pill(color,radius);
        d.setStroke(Math.max(1,dp(1)),border);
        return d;
    }

    GradientDrawable messageBubble() {
        GradientDrawable d=pill(recessed,16);
        float r=dp(16),tail=dp(5);
        d.setCornerRadii(new float[]{r,r,r,r,tail,tail,r,r});
        return d;
    }

    enum RowIcon { DOWNLOAD, EXPANDED, COLLAPSED }

    ShapeDrawable rowIcon(int color,RowIcon symbol) {
        Path path=new Path();
        if (symbol==RowIcon.DOWNLOAD) {
            path.moveTo(9,2); path.lineTo(9,11);
            path.moveTo(5,7); path.lineTo(9,11); path.lineTo(13,7);
            path.moveTo(3,12); path.lineTo(3,15); path.lineTo(15,15); path.lineTo(15,12);
        } else if (symbol==RowIcon.EXPANDED) {
            path.moveTo(4,7); path.lineTo(9,12); path.lineTo(14,7);
        } else {
            path.moveTo(7,4); path.lineTo(12,9); path.lineTo(7,14);
        }
        ShapeDrawable icon=new ShapeDrawable(new PathShape(path,18,18));
        Paint pen=icon.getPaint();
        pen.setAntiAlias(true);
        pen.setStyle(Paint.Style.STROKE);
        pen.setStrokeCap(Paint.Cap.ROUND);
        pen.setStrokeJoin(Paint.Join.ROUND);
        pen.setStrokeWidth(1.6f);
        pen.setColor(color);
        int size=dp(symbol==RowIcon.DOWNLOAD?18:15);
        icon.setBounds(0,0,size,size);
        return icon;
    }

    void stateBadge(TextView badge,String state,boolean running) {
        if (state.equals(badge.getTag()) && running==RunningLight.hasOrbit(badge)) return;
        badge.setTag(state);
        int color=muted, fill=recessed;
        switch (state) {
            case "working": case "waiting": case "paused":
                color=dark?0xffe5cd63:0xff815f08;
                fill=dark?0x26cab43e:0x26b38b1c;
                break;
            case "done":
                color=dark?0xffabd594:0xff406e32;
                fill=dark?0x247aae66:0x2463984f;
                break;
            case "failed": case "blocked": case "offline":
                color=warning;
                fill=0x1fde5555;
                break;
        }
        badge.setText(WorkspaceProtocol.label(state));
        badge.setTextColor(color);
        badge.setBackground(pill(fill,12));
        RunningLight.indicator(badge,this,running,color);
        badge.setCompoundDrawablePadding(dp(5));
        pad(badge,8,2);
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
        try { return activityTime(Instant.parse(raw)); }
        catch (DateTimeException invalid) { return ""; }
    }

    static String activityTime(Instant instant) {
        try {
            ZoneId zone=ZoneId.systemDefault();
            ZonedDateTime when=instant.atZone(zone), now=ZonedDateTime.now(zone);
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
        return !WorkspaceProtocol.emptyQueue(node) && (node.optBoolean("queueFailed") || node.optBoolean("queuePaused"));
    }

    static String queueLabel(JSONObject node) {
        if (WorkspaceProtocol.emptyQueue(node)) return "";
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
        b.setForeground(new RippleDrawable(ColorStateList.valueOf(dark?0x28ffffff:0x202454cd),null,pill(0xffffffff,11)));
        b.setTextColor(primary ? 0xffffffff : accent);
        b.setBackground(primary?pill(bubble,12):new InsetDrawable(pill(recessed,9),dp(3),dp(3),dp(3),dp(3)));
        pad(b,13,7);
    }

    Button button(String title, boolean primary, Runnable click) {
        Button b = new Button(activity);
        // Keep adjacent controls visually separate without shrinking their touch targets.
        b.setStateListAnimator(null);
        b.setElevation(0);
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
        input.setTextSize(16);
        styleEditor(input);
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

    void editorInk(EditText input) {
        input.setTextColor(fg);
        input.setHintTextColor(muted);
        input.setHighlightColor(dark?0x6689baff:0x403d83d3);
        if (android.os.Build.VERSION.SDK_INT>=29 && input.getTextCursorDrawable()!=null)
            input.getTextCursorDrawable().mutate().setTint(accent);
    }

    void styleEditor(EditText input) {
        editorInk(input);
        StateListDrawable background=new StateListDrawable();
        GradientDrawable focused=pill(recessed,12);
        focused.setStroke(Math.max(1,dp(1)),bubble);
        background.addState(new int[]{android.R.attr.state_focused},focused);
        background.addState(new int[0],outlined(recessed,12));
        input.setBackground(background);
    }

    void refreshBadge(TextView badge) {
        if (!(badge.getTag() instanceof String state)) return;
        CharSequence label=badge.getText();
        badge.setTag(null);
        stateBadge(badge,state,RunningLight.hasOrbit(badge));
        badge.setText(label);
    }

    private void styleCard(LinearLayout form) {
        GradientDrawable card = pill(dark ? 0xff20232b : 0xffffffff,14);
        card.setStroke(Math.max(1,dp(1)),dark ? 0x65e5cd63 : 0x66815f08);
        form.setBackground(new InsetDrawable(card,dp(10),dp(4),dp(10),dp(8)));
    }

    private void styleOption(Button option) {
        GradientDrawable chosen = pill(soft,9);
        chosen.setStroke(Math.max(1,dp(1)),bubble);
        StateListDrawable rows = new StateListDrawable();
        rows.addState(new int[]{android.R.attr.state_selected},chosen);
        rows.addState(new int[]{android.R.attr.state_focused},outlined(soft,9));
        rows.addState(new int[0],pill(0,9));
        option.setBackground(new InsetDrawable(rows,0,dp(2),0,dp(2)));
    }

    void refreshForm(LinearLayout form) {
        styleCard(form);
        for (int i=0;i<form.getChildCount();i++) {
            View child=form.getChildAt(i);
            if (child instanceof EditText field) styleEditor(field);
            else if (child instanceof Button button && i==form.getChildCount()-1)
                button.setBackground(new InsetDrawable(pill(bubble,8),0,dp(6),0,dp(6)));
            else if (child instanceof TextView label) {
                label.setTextColor(fg);
                if (label instanceof Button option) styleOption(option);
            } else child.setBackgroundColor(border);
        }
    }

    /** Kept alive across identical polls so selections and composing text survive. */
    LinearLayout form(JSONObject pending, boolean direct, Consumer<String> submit) {
        LinearLayout form = box(true);
        styleCard(form);
        form.setPadding(dp(22),dp(14),dp(22),dp(12));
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
        send.setTextSize(13);
        send.setBackground(new InsetDrawable(pill(bubble,8),0,dp(6),0,dp(6)));
        pad(send,12,8);
        LinearLayout.LayoutParams action = new LinearLayout.LayoutParams(-2,-2);
        action.gravity = Gravity.END;
        action.topMargin = dp(3);
        form.addView(send,action);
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
            if (form.getChildCount()>0) {
                View divider = new View(activity);
                divider.setBackgroundColor(border);
                LinearLayout.LayoutParams rule = new LinearLayout.LayoutParams(-1,Math.max(1,dp(1)));
                rule.topMargin = rule.bottomMargin = dp(8);
                form.addView(divider,rule);
            }
            TextView heading = text(title,14,fg,true);
            marker(heading,"?");
            pad(heading,0,4);
            if (android.os.Build.VERSION.SDK_INT>=28) heading.setAccessibilityHeading(true);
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
                option.setGravity(Gravity.START | Gravity.CENTER_VERTICAL);
                option.setTextColor(fg);
                option.setTypeface(Typeface.DEFAULT);
                option.setSingleLine(false);
                marker(option,String.valueOf(i+1));
                styleOption(option);
                pad(option,7,8);
                options.add(option);
                form.addView(option,new LinearLayout.LayoutParams(-1,-2));
            }
            if (custom!=null) {
                marker(custom,String.valueOf(choices.length()+1));
                pad(custom,7,8);
                form.addView(custom);
            }
        }

        // Decorative only: keep the accessible label and submitted option text intact.
        private void marker(TextView label, String number) {
            boolean question = number.equals("?");
            ShapeDrawable badge = new ShapeDrawable() {
                @Override public void draw(android.graphics.Canvas canvas) {
                    Paint pen = getPaint();
                    float center = getBounds().exactCenterX();
                    boolean checked = label.isSelected();
                    pen.setAntiAlias(true);
                    pen.setColor(question ? (dark ? 0x26cab43e : 0x26b38b1c) :
                        checked ? bubble : (dark ? 0x14ffffff : 0x100a0a0c));
                    canvas.drawCircle(center,center,center,pen);
                    pen.setColor(question ? (dark ? 0xffe5cd63 : 0xff815f08) : checked ? 0xffffffff : fg);
                    pen.setTextAlign(Paint.Align.CENTER);
                    pen.setTextSize(center*1.12f);
                    pen.setTypeface(Typeface.DEFAULT_BOLD);
                    canvas.drawText(checked ? "✓" : number,center,center-(pen.ascent()+pen.descent())/2,pen);
                }
            };
            int size = Math.max(dp(19),Math.round(label.getTextSize()*1.3f));
            badge.setBounds(0,0,size,size);
            label.setCompoundDrawablesRelative(badge,null,null,null);
            label.setCompoundDrawablePadding(dp(9));
        }

        void update(Runnable changed) {
            for (int i=0; i<options.size(); i++) {
                Button b=options.get(i);
                b.setSelected(selected.contains(i));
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
