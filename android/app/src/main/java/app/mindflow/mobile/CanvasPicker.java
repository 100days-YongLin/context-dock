package app.mindflow.mobile;

import android.graphics.Typeface;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.inputmethod.EditorInfo;
import android.widget.BaseAdapter;
import android.widget.EditText;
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
    private final TextView count, empty;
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
        setBackgroundColor(ui.bg);
        setSaveFromParentEnabled(false);
        setFocusableInTouchMode(true);
        setDefaultFocusHighlightEnabled(false);

        LinearLayout head = ui.box(false);
        ui.pad(head, 14, 10);
        head.setBackgroundColor(ui.surface);
        head.addView(ui.text("切换画布", 20, ui.fg, true));
        count = ui.text("", 14, ui.muted, false);
        ui.pad(count, 10, 0);
        head.addView(count, new LayoutParams(0, -2, 1));
        head.addView(ui.button("取消", false, cancel));
        addView(head, -1, -2);

        search = ui.editor("搜索画布名称", this::filter);
        search.setSingleLine(true);
        search.setInputType(InputType.TYPE_CLASS_TEXT);
        search.setImeOptions(EditorInfo.IME_ACTION_DONE | EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING);
        search.setBackground(ui.pill(ui.surface, 14));
        search.setMinHeight(ui.dp(48));
        LayoutParams field = new LayoutParams(-1, -2);
        field.setMargins(ui.dp(14), ui.dp(12), ui.dp(14), ui.dp(4));
        addView(search, field);

        empty = ui.text("没有匹配的画布", 16, ui.muted, false);
        empty.setGravity(Gravity.CENTER);
        ui.pad(empty, 14, 28);
        addView(empty);
        list = new ListView(ui.activity);
        list.setDivider(null);
        list.setDividerHeight(ui.dp(6));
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

    void update(JSONArray index, String selected) {
        if (selected.equals(current) && index.toString().equals(pages.toString())) return;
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
                ui.pad(row, 14, 12);
                row.setMinimumHeight(ui.dp(58));
                row.addView(ui.text("", 13, ui.muted, false), ui.dp(36), -2);
                row.addView(ui.text("", 16, ui.fg, false), new LayoutParams(0, -2, 1));
                TextView marker = ui.text("", 14, ui.accent, true);
                marker.setPadding(ui.dp(10), 0, 0, 0);
                row.addView(marker);
            }
            JSONObject item = getItem(position);
            String id = str(item, "id");
            boolean selected = current.equals(id);
            row.setTag(id);
            row.setBackground(ui.pill(selected ? ui.soft : ui.surface, 14));
            ((TextView) row.getChildAt(0)).setText(String.valueOf(getItemId(position) + 1));
            TextView name = (TextView) row.getChildAt(1);
            name.setText(str(item, "title"));
            name.setTextColor(selected ? ui.accent : ui.fg);
            name.setTypeface(selected ? Typeface.DEFAULT_BOLD : Typeface.DEFAULT);
            ((TextView) row.getChildAt(2)).setText(selected ? "✓ 当前" : "");
            return row;
        }
    }
}
