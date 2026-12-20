package app.mindflow.mobile;

import android.content.res.ColorStateList;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.InsetDrawable;
import android.graphics.drawable.StateListDrawable;
import android.view.View;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;

import static android.view.ViewGroup.LayoutParams.WRAP_CONTENT;

/** Native counterparts of the desktop brand, #mobile-pair and dialog controls. */
final class ConnectionStyle {
    private final WorkspaceWidgets ui;
    final int background, ink, secondary, muted, blue, online;
    private final int surface, line, action, accent;

    ConnectionStyle(WorkspaceWidgets ui) {
        this.ui = ui;
        background = ui.dark ? 0xff1e2027 : 0xfffafbfd;
        surface = ui.dark ? 0xff2b2e36 : 0xffffffff;
        line = ui.dark ? 0x24ffffff : 0x21000000;
        ink = ui.fg;
        secondary = ui.dark ? 0xffbcbdc6 : 0xff3f3f46;
        muted = ui.dark ? 0xffa6a7b0 : 0xff62626b;
        blue = ui.dark ? 0xff82baff : 0xff005bd8;
        online = ui.dark ? 0xffabd594 : 0xff406e32;
        action = ui.dark ? 0xff176bd5 : 0xff006be6;
        accent = ui.dark ? 0xff2f71e3 : 0xff2f75c3;
    }

    private GradientDrawable outline(int radius, boolean focused) {
        GradientDrawable shape = ui.pill(surface, radius);
        shape.setStroke(ui.dp(focused ? 2 : 1), focused ? accent : line);
        return shape;
    }

    void card(View view) {
        view.setBackground(outline(12, false));
        ui.pad(view, 12, 10);
    }

    void field(EditText input) {
        StateListDrawable border = new StateListDrawable();
        border.addState(new int[]{android.R.attr.state_focused}, outline(8, true));
        border.addState(new int[]{}, outline(8, false));
        input.setBackground(border);
        input.setTextColor(ink);
        input.setHintTextColor(muted);
        input.setTextSize(16);
        input.setMinimumHeight(ui.dp(48));
        ui.pad(input, 12, 10);
    }

    Button button(String label, boolean primary, Runnable click) {
        Button button = ui.button(label, primary, click);
        button.setBackground(new InsetDrawable(primary ? ui.pill(action, 9) : outline(9, false),
            0, ui.dp(3), 0, ui.dp(3)));
        button.setTextColor(primary ? 0xffffffff : ink);
        button.setMinHeight(ui.dp(48));
        ui.pad(button, 12, 8);
        return button;
    }

    Button link(String label, Runnable click) {
        Button button = ui.button(label, false, click);
        button.setBackground(null);
        button.setTextColor(new ColorStateList(new int[][]{{-android.R.attr.state_enabled}, {}},
            new int[]{muted, blue}));
        button.setMinWidth(ui.dp(48));
        button.setMinHeight(ui.dp(48));
        ui.pad(button, 6, 8);
        return button;
    }

    LinearLayout header() {
        LinearLayout header = ui.box(false);
        header.setMinimumHeight(ui.dp(48));
        header.addView(symbol(true), ui.dp(24), ui.dp(24));
        TextView brand = ui.text("MindFlow", 16, ink, true);
        brand.setLetterSpacing(-.01f);
        brand.setPadding(ui.dp(7), 0, 0, 0);
        header.addView(brand, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1));
        return header;
    }

    LinearLayout title(String title, String subtitle) {
        LinearLayout row = ui.box(false);
        row.addView(symbol(false), ui.dp(38), ui.dp(38));
        LinearLayout labels = ui.box(true);
        labels.setPadding(ui.dp(12), 0, 0, 0);
        labels.addView(ui.text(title, 19, ink, true));
        labels.addView(ui.text(subtitle, 14, secondary, false));
        row.addView(labels, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1));
        return row;
    }

    LinearLayout device(LinearLayout labels) {
        LinearLayout row = ui.box(false);
        card(row);
        row.addView(symbol(false), ui.dp(24), ui.dp(24));
        ui.pad(labels, 10, 0);
        row.addView(labels, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1));
        return row;
    }

    // The two 24-unit paths match ICONS.flow and ICONS.laptop in runtime.js.
    private View symbol(boolean brand) {
        return new View(ui.activity) {
            final Paint pen = new Paint(Paint.ANTI_ALIAS_FLAG);
            final Path path = new Path();
            @Override protected void onDraw(Canvas canvas) {
                canvas.scale(getWidth()/24f, getHeight()/24f);
                path.rewind();
                pen.setStyle(Paint.Style.STROKE);
                pen.setStrokeJoin(Paint.Join.ROUND);
                if (brand) {
                    pen.setStyle(Paint.Style.FILL);
                    pen.setColor(accent);
                    canvas.drawRoundRect(0, 0, 24, 24, 7, 7, pen);
                    canvas.scale(.83f, .83f, 12, 12);
                    pen.setStyle(Paint.Style.STROKE);
                    pen.setColor(0xffffffff);
                    pen.setStrokeWidth(2);
                    canvas.drawCircle(6, 12, 2.5f, pen);
                    canvas.drawCircle(18, 7, 2.5f, pen);
                    canvas.drawCircle(18, 17, 2.5f, pen);
                    path.moveTo(8.5f, 11.2f);
                    path.cubicTo(12, 10, 13, 7.5f, 15.5f, 7.2f);
                    path.moveTo(8.5f, 12.8f);
                    path.cubicTo(12, 14, 13, 16.5f, 15.5f, 16.8f);
                } else {
                    pen.setColor(blue);
                    pen.setStrokeWidth(1.8f);
                    canvas.drawRoundRect(4, 4, 20, 17, 2, 2, pen);
                    path.moveTo(2, 18);
                    path.lineTo(22, 18);
                    path.lineTo(20, 20);
                    path.lineTo(4, 20);
                    path.close();
                }
                canvas.drawPath(path, pen);
            }
        };
    }
}
