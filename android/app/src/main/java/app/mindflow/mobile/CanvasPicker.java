package app.mindflow.mobile;

import android.graphics.Typeface;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.inputmethod.EditorInfo;
import android.widget.BaseAdapter;
import android.widget.EditText;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ListView;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;
import java.util.ArrayList;
import java.util.Locale;
import java.util.function.Consumer;

import static app.mindflow.mobile.WorkspaceProtocol.str;

/** A temporary, searchable list. Selecting a row is the only way to change canvases. */
final class CanvasPicker extends LinearLayout {
    private final WorkspaceWidgets ui;
    private final TextView title, count, empty;
    private final Button close;
    private final LinearLayout head;
    private final EditText search;
    private final ListView list;
    private final Rows rows = new Rows();
    private final ArrayList<Integer> filtered = new ArrayList<>();
    private JSONArray pages;
    private String current;

    CanvasPicker(WorkspaceWidgets ui, Runnable cancel, Consumer<String> choose) {
        super(ui.activity);
        this.ui = ui;
        setOrientation(VERTICAL);
        setBackgroundColor(ui.surface);
        setSaveFromParentEnabled(false);
        setFocusableInTouchMode(true);
        setDefaultFocusHighlightEnabled(false);

        head = ui.box(false);
        ui.pad(head, 14, 10);
        head.setBackgroundColor(ui.surface);
        title=ui.text("切换画布", 17, ui.fg, true);
        head.addView(title);
        count = ui.text("", 12, ui.muted, false);
        ui.pad(count, 10, 0);
        head.addView(count, new LayoutParams(0, -2, 1));
        close=ActionIcon.apply(ui.button("取消", false, cancel), ActionIcon.Symbol.CLOSE, "取消切换画布");
        head.addView(close);
        addView(head, -1, -2);

        search = ui.editor("搜索画布名称", this::filter);
        search.setSingleLine(true);
        search.setInputType(InputType.TYPE_CLASS_TEXT);
        search.setImeOptions(EditorInfo.IME_ACTION_DONE | EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING);
        search.setBackground(ui.outlined(ui.recessed, 9));
        search.setTextSize(15);
        ActionIcon.leading(search, ActionIcon.Symbol.SEARCH, ui.muted);
        ui.pad(search, 12, 6);
        search.setMinHeight(ui.dp(48));
        LayoutParams field = new LayoutParams(-1, -2);
        field.setMargins(ui.dp(14), 0, ui.dp(14), ui.dp(4));
        addView(search, field);

        empty = ui.text("没有匹配的画布", 16, ui.muted, false);
        empty.setGravity(Gravity.CENTER);
        ui.pad(empty, 14, 28);
        addView(empty);
        list = new ListView(ui.activity);
        list.setDivider(null);
        list.setDividerHeight(ui.dp(2));
        list.setClipToPadding(false);
        ui.pad(list, 14, 8);
        list.setAdapter(rows);
        list.setOnItemClickListener((parent, view, index, id) -> {
            // Never reinterpret a stale position after a catalog refresh.
            if (index < 0 || index >= filtered.size()) return;
            String key = str(rows.getItem(index), "id");
            if (key.equals(view.getTag())) choose.accept(key);
        });
        addView(list, new LayoutParams(-1, 0, 1));
    }

    void refreshTheme() {
        setBackgroundColor(ui.surface);
        head.setBackgroundColor(ui.surface);
        title.setTextColor(ui.fg);
        ui.style(close,false);
        ActionIcon.apply(close,ActionIcon.Symbol.CLOSE,"取消切换画布");
        count.setTextColor(ui.muted);
        empty.setTextColor(ui.muted);
        ui.editorInk(search);
        search.setBackground(ui.outlined(ui.recessed,9));
        ActionIcon.leading(search,ActionIcon.Symbol.SEARCH,ui.muted);
        rows.notifyDataSetChanged();
    }

    void update(JSONArray index, String selected) {
        if (selected.equals(current) && WorkspaceProtocol.sameRows(index,pages)) return;
        current = selected;
        pages = index;
        filter();
    }

    private void filter() {
        if (pages == null) return;
        String query = search.getText().toString().trim().toLowerCase(Locale.ROOT);
        filtered.clear();
        for (int i = 0; i < pages.length(); i++) {
            JSONObject page = pages.optJSONObject(i);
            if (!str(page, "title").toLowerCase(Locale.ROOT).contains(query)) continue;
            if (current.equals(str(page, "id"))) filtered.add(0, i);
            else filtered.add(i);
        }
        count.setText((query.isEmpty() ? "" : filtered.size() + " / ") + pages.length() + " 张");
        empty.setVisibility(filtered.isEmpty() ? VISIBLE : GONE);
        rows.notifyDataSetChanged();
        list.setSelection(0);
    }

    private final class Rows extends BaseAdapter {
        @Override public int getCount() { return filtered.size(); }
        @Override public long getItemId(int position) { return filtered.get(position); }
        @Override public JSONObject getItem(int position) { return pages.optJSONObject(filtered.get(position)); }

        @Override public View getView(int position, View recycled, ViewGroup parent) {
            LinearLayout row = (LinearLayout) recycled;
            if (row == null) {
                row = ui.box(false);
                ui.pad(row, 10, 8);
                row.setMinimumHeight(ui.dp(50));
                TextView number = ui.text("", 12, ui.muted, true);
                number.setGravity(Gravity.CENTER);
                row.addView(number, ui.dp(32), ui.dp(26));
                TextView title = ui.text("", 15, ui.fg, false);
                title.setPadding(ui.dp(10), 0, 0, 0);
                row.addView(title, new LayoutParams(0, -2, 1));
                TextView marker = ui.text("当前", 12, ui.accent, true);
                ActionIcon.leading(marker, ActionIcon.Symbol.CHECK, ui.accent);
                marker.setPadding(ui.dp(10), 0, 0, 0);
                row.addView(marker);
            }
            JSONObject item = getItem(position);
            String id = str(item, "id");
            boolean selected = current.equals(id);
            row.setTag(id);
            row.setBackground(selected ? ui.pill(ui.soft, 7) : null);
            TextView number = (TextView) row.getChildAt(0);
            number.setBackground(ui.pill(selected ? ui.bubble : ui.recessed, 7));
            number.setTextColor(selected ? 0xffffffff : ui.muted);
            number.setText(String.valueOf(getItemId(position) + 1));
            TextView name = (TextView) row.getChildAt(1);
            name.setText(str(item, "title"));
            name.setTextColor(selected ? ui.accent : ui.fg);
            name.setTypeface(selected ? Typeface.DEFAULT_BOLD : Typeface.DEFAULT);
            TextView marker = (TextView) row.getChildAt(2);
            marker.setVisibility(selected ? VISIBLE : GONE);
            return row;
        }
    }
}
