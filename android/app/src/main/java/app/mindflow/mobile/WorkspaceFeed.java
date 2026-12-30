package app.mindflow.mobile;

import android.content.ClipData;
import android.content.ClipDescription;
import android.content.ClipboardManager;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.drawable.ShapeDrawable;
import android.graphics.drawable.shapes.PathShape;
import android.os.Build;
import android.os.PersistableBundle;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.BaseAdapter;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ListView;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.time.DateTimeException;
import java.time.Instant;
import java.time.ZoneId;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.function.Consumer;

import static app.mindflow.mobile.WorkspaceProtocol.*;
import static app.mindflow.mobile.WorkspaceWidgets.RowIcon.*;

/** ListView keeps long transcripts virtualized. Anchor history by ordinal when
 * the server's sliding 100-message window drops older entries. */
final class WorkspaceFeed extends BaseAdapter {
    final ListView list;
    private final WorkspaceWidgets w;
    final ChatPictures pictures;
    private int imageEpoch;
    EarlierMessages earlier;
    private boolean prepending;
    private final Consumer<JSONObject> open, preview, save;
    private final List<JSONObject> rows = new ArrayList<>();
    private Map<Long,MarkdownMessage.Position> positions=new HashMap<>();
    private final Map<Integer,List<JSONObject>> progress=new HashMap<>();
    private final List<JSONObject> deliveries=new ArrayList<>();
    private final HashSet<Long> expanded=new HashSet<>();
    private boolean filesOpen, processing;
    private Button stopSource;
    private int lastUser=-1;
    private JSONArray previousItems, previousFiles;
    private String owner="", empty="";
    private boolean tasks;
    private MindMapLayout taskGraph;
    private int revision;
    private int alignRevision=-1;

    WorkspaceFeed(WorkspaceWidgets widgets, Consumer<JSONObject> open, Consumer<JSONObject> save) {
        this(widgets,open,save,save);
    }

    WorkspaceFeed(WorkspaceWidgets widgets, Consumer<JSONObject> open,
            Consumer<JSONObject> preview, Consumer<JSONObject> save) {
        this.preview=preview;
        w=widgets;
        pictures=new ChatPictures(w);
        this.open=open;
        this.save=save;
        list=new ListView(w.activity) {
            @Override public boolean dispatchTouchEvent(android.view.MotionEvent event) {
                if (earlier!=null && !tasks) earlier.touch(event);
                return super.dispatchTouchEvent(event);
            }
            @Override protected void onLayout(boolean changed,int l,int t,int r,int b) {
                super.onLayout(changed,l,t,r,b);
                if (alignRevision==revision && getChildCount()>0 && getLastVisiblePosition()==getCount()-1) {
                    alignRevision=-1;
                    View last=getChildAt(getChildCount()-1);
                    // ListView caps one scroll at a viewport. A single Markdown
                    // message can span several. Stop if no progress is possible.
                    int edge=getHeight()-getPaddingBottom();
                    while (last.getBottom()>edge && getHeight()>getPaddingTop()+getPaddingBottom()+1) {
                        int before=last.getBottom();
                        scrollListBy(before-edge);
                        if (last.getBottom()>=before || last.getParent()!=this) break;
                    }
                }
            }
            @Override protected void onSizeChanged(int width,int height,int oldWidth,int oldHeight) {
                // The new height is already installed. Compare with the old viewport
                // so opening the IME follows the tail only when it was in view.
                View last=getChildAt(getChildCount()-1);
                boolean pinned=!tasks && oldHeight>0 && last!=null && getLastVisiblePosition()==getCount()-1
                    && last.getBottom()<=oldHeight-getPaddingBottom()+1;
                super.onSizeChanged(width,height,oldWidth,oldHeight);
                // A resize saves the old first row after setSelection(). Reapply a
                // pending tail request when the draft gives way to verified history.
                if (alignRevision==revision || (pinned && height!=oldHeight)) latest();
            }
        };
        list.setDivider(null);
        list.setDividerHeight(w.dp(8));
        w.pad(list,14,10);
        list.setClipToPadding(false);
        list.setSaveEnabled(false);
        list.setAdapter(this);
        list.setOnItemClickListener((parent,view,index,id)->{
            if (tasks && index<rows.size()) open.accept(rows.get(index));
        });
    }

    void bindStop(Button source) {
        stopSource=source;
    }

    JSONObject bindHistory(String key,JSONObject page,JSONObject node,JSONObject chat,int generation) {
        if (earlier==null && pictures.reader!=null) pictures.history=earlier=new EarlierMessages(this);
        JSONObject view=earlier==null?chat:earlier.bind(key,page,node,chat,generation);
        pictures.bind(key,page,node,view,generation);
        return view;
    }

    void prepend(JSONObject page,JSONObject node,JSONObject view) {
        prepending=true;
        try { show(page,node,view,false); }
        finally { prepending=false; }
    }

    void verifyHistory(JSONObject current) {
        if (earlier!=null && !earlier.matches(current)) clearHistory();
    }

    void clearHistory() {
        if (earlier!=null) earlier.clear();
        pictures.clear();
    }

    void clear() {
        clearHistory();
        processing=false;
        revision++;
        owner=empty="";
        deliveries.clear();
        progress.clear();
        expanded.clear();
        filesOpen=false;
        previousItems=previousFiles=null;
        taskGraph=null;
        rows.clear();
        positions.clear();
        notifyDataSetInvalidated();
    }

    void latest() {
        if (tasks || (rows.isEmpty() && deliveries.isEmpty())) return;
        // Select before layout so a long chat doesn't first inflate the oldest Markdown rows.
        alignRevision=revision;
        list.setSelection(getCount()-1);
    }

    private boolean bottom() {
        return list.getChildCount()==0 || !list.canScrollVertically(1);
    }

    void showTasks(JSONObject page,MindMapLayout graph) {
        show(page,null,null,false,graph);
    }

    void show(JSONObject page, JSONObject node, JSONObject chat, boolean follow) {
        show(page,node,chat,follow,null);
    }

    private void show(JSONObject page,JSONObject node,JSONObject chat,boolean follow,MindMapLayout graph) {
        boolean isList=node==null;
        JSONArray items=isList?array(page,"nodes"):array(chat,"entries");
        JSONArray files=array(chat,"files");
        String nextOwner=new JSONArray().put(str(page,"id")).put(isList?"list":"chat")
            .put(str(node,"id")).put(str(node,"runtime")).put(str(node,"orcaSessionId")).toString();
        String nextEmpty=isList?"暂无任务，请在电脑上新建。":
            !str(node,"planId").isEmpty()?"请在电脑上查看计划详情。":
            chat!=null && chat.optBoolean("unavailable")?"对话暂不可用，请稍后刷新。":"暂无对话记录";
        // Previews have no verified state. A running tool alone cannot start the indicator.
        boolean live=!isList && "working".equals(str(chat,"state")) && !chat.optBoolean("unavailable")
            && (str(chat,"orcaSessionId").isEmpty() || str(chat,"orcaSessionId").equals(str(node,"orcaSessionId")))
            && new WorkspaceTaskState(node,chat).running;
        boolean switched=!nextOwner.equals(owner);
        boolean sameFiles=!switched && sameRows(previousFiles,files);
        if (imageEpoch==pictures.epoch && live==processing && sameFiles && empty.equals(nextEmpty) && sameRows(previousItems,items)) {
            if (follow && !isList) latest();
            return;
        }
        int first=list.getFirstVisiblePosition();
        int y=list.getChildCount()==0?0:list.getChildAt(0).getTop()-list.getPaddingTop();
        boolean stick=switched || follow || (!prepending && bottom());
        long ordinal=first>=0 && first<rows.size()?rows.get(first).optLong("ordinal",-1):-1;
        owner=nextOwner;
        imageEpoch=pictures.epoch;
        previousItems=items;
        previousFiles=files;
        tasks=isList;
        processing=live;
        lastUser=-1;
        taskGraph=!isList?null:graph!=null?graph:new MindMapLayout(page);
        empty=nextEmpty;
        if (!sameFiles) filesOpen=false;
        if (switched) expanded.clear();
        progress.clear();
        Map<Long,MarkdownMessage.Position> retained=new HashMap<>();
        rows.clear();
        for (int i=0;i<items.length();i++) {
            JSONObject item=items.optJSONObject(i);
            if (item==null) continue;
            if (!isList && "progress".equals(str(item,"kind"))) {
                String event=str(item,"text").trim();
                if (event.isEmpty() || !"assistant".equals(str(item,"role"))) continue;
                int index=rows.size()-1;
                if (!progress.containsKey(index) || earlier!=null && earlier.pageBoundary(i)) {
                    index=rows.size();
                    rows.add(item);
                    progress.put(index,new ArrayList<>());
                }
                progress.get(index).add(item);
                if (ordinal>=0 && item.optLong("ordinal",-1)==ordinal) first=index;
                continue;
            }
            if (!isList && !str(item,"kind").isEmpty() && !"message".equals(str(item,"kind"))) continue;
            if (!isList && ordinal>=0 && item.optLong("ordinal",-1)==ordinal) first=rows.size();
            if (!switched && !isList && !positions.isEmpty()) {
                long key=item.optLong("ordinal",-1);
                MarkdownMessage.Position position=positions.get(key);
                if (key>=0 && position!=null && position.source.equals(str(item,"text")))
                    retained.put(key,position);
            }
            if (!isList && "user".equals(str(item,"role"))) lastUser=rows.size();
            rows.add(item);
        }
        positions=retained;
        if (!expanded.isEmpty()) {
            HashSet<Long> retainedGroups=new HashSet<>();
            for (int i:progress.keySet()) retainedGroups.add(rows.get(i).optLong("ordinal",-1L-i));
            expanded.retainAll(retainedGroups);
        }
        // Session-level grants have no message ordinal. Never infer a delivery from text or fileHint.
        deliveries.clear();
        for (int i=0;!isList && i<files.length();i++) {
            JSONObject file=files.optJSONObject(i);
            String name=str(file,"name"), id=str(file,"id");
            if (id.trim().isEmpty() || name.trim().isEmpty() || name.matches("(?s).*[/\\\\\\p{Cntrl}\\u202a-\\u202e\\u2066-\\u2069].*")) continue;
            if (find(files,id)==file) deliveries.add(file);
        }
        revision++;
        notifyDataSetChanged();
        if (!tasks && stick) latest();
        else list.setSelectionFromTop(switched?0:Math.max(0,Math.min(first,getCount()-1)),switched?0:y);
    }

    @Override public int getCount() { return Math.max(1,rows.size())+(deliveries.isEmpty()?0:1); }
    @Override public Object getItem(int i) { return i<rows.size()?rows.get(i):null; }
    @Override public long getItemId(int i) { return i; }
    @Override public boolean areAllItemsEnabled() { return false; }
    @Override public boolean isEnabled(int i) { return tasks && i<rows.size(); }

    @Override public View getView(int i, View recycled, ViewGroup parent) {
        return rowView(i);
    }

    private View rowView(int i) {
        if (i>=Math.max(1,rows.size())) return footerView();
        // Keep the adapter positions stable for scroll anchors, even as live state changes.
        if (processing && i==Math.max(0,rows.size()-1)) {
            LinearLayout tail=w.box(true);
            if (!rows.isEmpty()) tail.addView(content(i),-1,-2);
            int version=revision;
            tail.addView(new FeedProcessing(w,stopSource,()->processing && revision==version),-1,-2);
            return tail;
        }
        return content(i);
    }

    private View content(int i) {
        if (rows.isEmpty()) {
            TextView placeholder=w.text(empty,14,w.muted,false);
            w.pad(placeholder,8,18);
            return placeholder;
        }
        JSONObject item=rows.get(i);
        if (tasks) return task(item);
        if (progress.containsKey(i)) return events(i,item);
        boolean user="user".equals(str(item,"role"));
        LinearLayout row=w.box(!user);
        row.setGravity(user?Gravity.END:Gravity.START);
        row.setPadding(0,w.dp(5),0,w.dp(5));
        long key=item.optLong("ordinal",-1L-i);
        String source=str(item,"text");
        MarkdownMessage.Position position=positions.compute(key,(ignored,current)->
            current!=null && current.source.equals(source)?current:new MarkdownMessage.Position(source));
        // Both roles use the inspector's normal ink on neutral backgrounds.
        View body=new MarkdownMessage(w,false).render(position,()->{
            if (i>=rows.size() || rows.get(i)!=item) return;
            revision++;
            notifyDataSetChanged();
            list.setSelectionFromTop(i,0);
        });
        if (body instanceof LinearLayout message) {
            decorateMarkdown(message);
            for (int j=0;j<message.getChildCount();j++) {
                if (message.getChildAt(j) instanceof TextView text) {
                    text.setTextSize(15);
                    text.setLineSpacing(w.dp(4),1);
                }
            }
        }
        if (imageCount(item)>0) {
            LinearLayout media=w.box(true);
            media.setGravity(user?Gravity.END:Gravity.START);
            if (!source.trim().isEmpty()) media.addView(body);
            media.addView(pictures.strip(item,user),-2,-2);
            body=media;
        }
        if (user) {
            body.setBackground(w.messageBubble());
            w.pad(body,14,8);
            // Measure against the actual column, including in split screen.
            row.setBaselineAligned(false);
            row.addView(new android.widget.Space(w.activity),new LinearLayout.LayoutParams(0,0,.15f));
            LinearLayout slot=w.box(true);
            slot.setGravity(Gravity.END);
            if (imageCount(item)>0) slot.addView(body,-2,-2);
            else slot.addView(body);
            if (!source.trim().isEmpty()) slot.addView(copyButton(source),-2,-2);
            row.addView(slot,new LinearLayout.LayoutParams(0,-2,.85f));
        } else {
            body.setPadding(0,0,0,0);
            row.addView(body,-1,-2);
            if (!source.trim().isEmpty()) row.addView(copyButton(source),-2,-2);
        }
        return row;
    }

    // MarkdownMessage owns paging, selection and partial-code clipboard boundaries.
    private void decorateMarkdown(LinearLayout group) {
        for (int i=0;i<group.getChildCount();i++) {
            View child=group.getChildAt(i);
            if (child instanceof LinearLayout nested) decorateMarkdown(nested);
            else if (child instanceof Button button) {
                switch (button.getText().toString()) {
                    case "复制代码", "复制本段" -> decorateCopy(button);
                    case "上一段", "下一段" -> {
                        ActionIcon.apply(button,"上一段".contentEquals(button.getText())
                            ?ActionIcon.Symbol.BACK:ActionIcon.Symbol.ENTER);
                        button.setLayoutParams(new LinearLayout.LayoutParams(-2,-2));
                        group.setGravity(Gravity.CENTER);
                    }
                }
            }
        }
    }

    private Button copyButton(String source) {
        Button copy=w.button("复制消息",false,()->{
            try {
                ClipboardManager clipboard=w.activity.getSystemService(ClipboardManager.class);
                ClipData message=ClipData.newPlainText("消息",source);
                if (Build.VERSION.SDK_INT>=33) {
                    PersistableBundle extras=new PersistableBundle();
                    extras.putBoolean(ClipDescription.EXTRA_IS_SENSITIVE,true);
                    message.getDescription().setExtras(extras);
                }
                clipboard.setPrimaryClip(message);
                if (Build.VERSION.SDK_INT<33)
                    Toast.makeText(w.activity,"消息已复制",Toast.LENGTH_SHORT).show();
            } catch (RuntimeException denied) {
                Toast.makeText(w.activity,"复制失败，请长按选择文本",Toast.LENGTH_SHORT).show();
            }
        });
        copy.setTextColor(w.muted);
        decorateCopy(copy);
        return copy;
    }

    private void decorateCopy(Button button) {
        Path path=new Path();
        path.addRoundRect(9,9,22,22,2,2,Path.Direction.CW);
        path.moveTo(5,15); path.lineTo(4,15); path.quadTo(2,15,2,13);
        path.lineTo(2,4); path.quadTo(2,2,4,2); path.lineTo(13,2);
        path.quadTo(15,2,15,4); path.lineTo(15,5);
        button.setContentDescription(button.getText());
        button.setTooltipText(button.getText());
        button.setText("");
        button.setBackground(null);
        int size=w.dp(17), target=w.dp(48), inset=(target-size)/2;
        button.setMinWidth(target);
        button.setMinHeight(target);
        button.setPadding(inset,0,target-size-inset,0);
        button.setCompoundDrawablesRelative(messageGlyph(path,button.getCurrentTextColor(),size),null,null,null);
    }

    private ShapeDrawable attachmentIcon(int color) {
        Path path=new Path();
        path.moveTo(21,11); path.lineTo(12,20);
        path.cubicTo(6,26,-3,17,3,11); path.lineTo(12,3);
        path.cubicTo(16,-1,22,5,18,9); path.lineTo(9,18);
        path.cubicTo(7,20,4,17,6,15); path.lineTo(14,7);
        return messageGlyph(path,color,w.dp(17));
    }

    private LinearLayout disclosure(String title,int color,boolean shown,Runnable toggle,FeedToolBatch batch) {
        boolean tools=batch!=null;
        LinearLayout row=w.box(false);
        w.pad(row,tools?0:8,3);
        row.setMinimumHeight(w.dp(tools?44:48));
        TextView label=w.line(title,tools?12:14,color,!tools);
        View arrow=new View(w.activity);
        arrow.setBackground(w.rowIcon(color,shown?EXPANDED:COLLAPSED));
        arrow.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        row.addView(arrow,w.dp(18),w.dp(18));
        String description=title;
        if (tools) {
            TextView heading=w.line(batch.heading+" · ",12,color,false);
            heading.setCompoundDrawablesRelative(toolIcon(batch.icon,color),null,null,null);
            heading.setCompoundDrawablePadding(w.dp(5));
            heading.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
            row.addView(heading);
            description=batch.heading+"，"+title;
        } else {
            label.setCompoundDrawablesRelative(attachmentIcon(color),null,null,null);
        }
        row.setContentDescription(description+(shown?"，已展开，收起":"，已收起，展开"));
        row.setFocusable(true);
        label.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        label.setCompoundDrawablePadding(w.dp(6));
        row.addView(label,WorkspaceWidgets.grow());
        int version=revision;
        row.setOnClickListener(v->{
            if (version!=revision) return;
            int index=list.getFirstVisiblePosition();
            View first=list.getChildAt(0);
            int top=first==null?0:first.getTop()-list.getPaddingTop();
            int clicked=v.isAttachedToWindow()?list.getPositionForView(v):-1;
            View child=list.getChildAt(clicked-index);
            if (!shown && child!=null) {
                index=clicked;
                top=Math.min(child.getTop()-list.getPaddingTop(),list.getHeight()/3);
            }
            toggle.run();
            revision++;
            notifyDataSetChanged();
            list.setSelectionFromTop(index,top);
        });
        return row;
    }

    // Only use the projected category.
    private ShapeDrawable toolIcon(String event,int color) {
        int split=event.indexOf(" · ");
        Path path=new Path();
        switch (split<0?event:event.substring(0,split)) {
            case "读取文件", "编辑文件", "写入文件", "修改文件" -> {
                path.moveTo(5,2); path.lineTo(14,2); path.lineTo(19,7);
                path.lineTo(19,22); path.lineTo(5,22); path.close();
                path.moveTo(14,2); path.lineTo(14,7); path.lineTo(19,7);
                path.moveTo(9,12); path.lineTo(15,12);
                path.moveTo(9,16); path.lineTo(13,16);
            }
            case "搜索" -> {
                path.addCircle(10,10,7,Path.Direction.CW);
                path.moveTo(15,15); path.lineTo(21,21);
            }
            case "命令" -> {
                path.addRoundRect(2,4,22,20,3,3,Path.Direction.CW);
                path.moveTo(6,9); path.lineTo(9,12); path.lineTo(6,15);
                path.moveTo(12,15); path.lineTo(17,15);
            }
            default -> {
                // Same wrench silhouette as the desktop tool summary.
                path.moveTo(15,7); path.lineTo(17,9); path.lineTo(21,5);
                path.cubicTo(23,10,19,15,14,14); path.lineTo(7,21);
                path.cubicTo(4,23,1,20,3,17); path.lineTo(10,10);
                path.cubicTo(9,5,14,1,19,3); path.close();
            }
        }
        return messageGlyph(path,color,w.dp(14));
    }

    private ShapeDrawable messageGlyph(Path path,int color,int size) {
        ShapeDrawable icon=new ShapeDrawable(new PathShape(path,24,24));
        Paint pen=icon.getPaint();
        pen.setAntiAlias(true);
        pen.setStyle(Paint.Style.STROKE);
        pen.setStrokeWidth(1.8f);
        pen.setStrokeJoin(Paint.Join.ROUND);
        pen.setStrokeCap(Paint.Cap.ROUND);
        pen.setColor(color);
        icon.setBounds(0,0,size,size);
        return icon;
    }

    private static final DateTimeFormatter STEP_TIME=DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss");

    private String stepTime(JSONObject step) {
        // The mobile projection may omit timestamps. Never substitute the poll time.
        Object timestamp=step.opt("timestamp");
        try {
            Instant instant;
            if (timestamp instanceof String iso && !iso.isEmpty()) instant=Instant.parse(iso);
            else if (timestamp instanceof Long ms && ms>=1_000_000_000_000L && ms<10_000_000_000_000L)
                instant=Instant.ofEpochMilli(ms);
            else return "";
            return STEP_TIME.format(instant.atZone(ZoneId.systemDefault()));
        } catch (DateTimeException invalid) { return ""; }
    }

    private TextView progressLine(JSONObject step,int number,boolean live) {
        String event=FeedToolBatch.event(step,live);
        String time=stepTime(step);
        int color=FeedToolBatch.error(event)?w.warning:w.muted;
        String detail="第 "+number+" 步"+(time.isEmpty()?"":" · "+time)+"\n"+event;
        TextView line=w.text(detail,12,color,false);
        line.setLineSpacing(w.dp(2),1);
        line.setCompoundDrawablesRelative(toolIcon(str(step,"text"),color),null,null,null);
        line.setCompoundDrawablePadding(w.dp(6));
        w.pad(line,12,5);
        return line;
    }

    private View events(int index,JSONObject item) {
        List<JSONObject> events=progress.get(index);
        long key=item.optLong("ordinal",-1L-index);
        boolean shown=expanded.contains(key);
        LinearLayout block=w.box(true);
        boolean live=processing && index>lastUser;
        FeedToolBatch batch=new FeedToolBatch(events,live);
        block.addView(disclosure(batch.summary,batch.failed?w.warning:w.muted,shown,()->{
            if (shown) expanded.remove(key); else expanded.add(key);
        },batch),-1,-2);
        if (shown) {
            LinearLayout steps=w.box(false);
            steps.setPadding(w.dp(12),0,0,w.dp(4));
            View rail=new View(w.activity);
            rail.setBackgroundColor(w.border);
            steps.addView(rail,Math.max(1,w.dp(1)),-1);
            LinearLayout lines=w.box(true);
            for (int i=0;i<events.size();i++) lines.addView(progressLine(events.get(i),i+1,live));
            steps.addView(lines,WorkspaceWidgets.grow());
            block.addView(steps,-1,-2);
        }
        return block;
    }

    private String fileLabel(JSONObject file) {
        long size=file.optLong("size",-1);
        String detail="hub".equals(str(file,"source"))?"本轮交付":
            size<0?"":(size/1024+(size%1024==0?0:1))+" KB";
        return str(file,"name")+(detail.isEmpty()?"":"  ·  "+detail);
    }

    private View footerView() {
        LinearLayout section=w.box(true);
        section.setBackground(w.outlined(w.surface,12));
        String title="交付文件 · "+deliveries.size();
        if (!filesOpen && deliveries.size()==1) title="交付文件 · "+fileLabel(deliveries.get(0));
        section.addView(disclosure(title,w.accent,filesOpen,()->filesOpen=!filesOpen,null),-1,-2);
        if (filesOpen) for (JSONObject file:deliveries) {
            boolean supported=FilePreview.supports(str(file,"name"));
            LinearLayout row=w.box(false);
            row.setGravity(Gravity.CENTER_VERTICAL);
            w.pad(row,10,4);
            TextView name=w.text(fileLabel(file),14,w.fg,false);
            name.setMaxLines(3);
            name.setEllipsize(TextUtils.TruncateAt.END);
            row.addView(name,WorkspaceWidgets.grow());
            row.setMinimumHeight(w.dp(52));
            row.setFocusable(true);
            row.setContentDescription((supported?"预览文件 ":"下载文件 ")+fileLabel(file));
            int version=revision;
            row.setOnClickListener(v->{
                if (revision==version && filesOpen && deliveries.contains(file))
                    (supported?preview:save).accept(file);
            });
            TextView action=w.text(supported?"预览":"下载",14,w.accent,true);
            w.pad(action,8,6);
            row.addView(action,-2,-2);
            if (supported) {
                TextView export=w.text("另存为",13,w.accent,false);
                w.pad(export,6,4);
                export.setMinimumHeight(w.dp(48));
                export.setMinimumWidth(w.dp(48));
                export.setGravity(Gravity.CENTER);
                export.setFocusable(true);
                export.setContentDescription("另存为 "+str(file,"name"));
                export.setOnClickListener(v->{
                    if (revision==version && filesOpen && deliveries.contains(file)) save.accept(file);
                });
                row.addView(export,-2,-2);
            }
            section.addView(row,-1,-2);
        }
        return section;
    }

    private View task(JSONObject node) {
        LinearLayout card=w.box(true);
        card.setBackground(w.pill(w.surface,14));
        w.pad(card,13,10);
        MindMapLayout.Card info=taskGraph.cards.get(str(node,"id"));
        if (info==null) info=new MindMapLayout.Card(node);
        String status=WorkspaceWidgets.taskStatus(info);
        int color=w.statusColor(info);
        LinearLayout heading=w.box(false);
        TextView title=w.text(info.title,16,w.fg,true);
        title.setMaxLines(2);
        title.setEllipsize(TextUtils.TruncateAt.END);
        heading.addView(title,WorkspaceWidgets.grow());
        heading.addView(w.line("  "+status,13,color,true));
        card.addView(heading,-1,-2);
        String host=str(node,"host");
        LinearLayout meta=w.details(engine(node)+(host.isEmpty()?"":" · "+host),WorkspaceWidgets.activityTime(node));
        w.pad(meta,0,3);
        card.addView(meta,-1,-2);
        String queued=WorkspaceWidgets.queueLabel(node);
        if (!queued.isEmpty()) {
            Object first=array(node,"queuePreview").opt(0);
            String preview=first instanceof String && node.optInt("queueCount")>0?"   "+first:"";
            card.addView(w.line(queued+preview,13,WorkspaceWidgets.queueIssue(node)?w.warning:w.accent,true));
        }
        String detail=info.pending?str(node,"pendingQuestionTitle"):"";
        if (detail.isEmpty() && !str(node,"guidance").isEmpty()) detail=new WorkspaceTaskState(node,null).warning(node);
        if (detail.isEmpty()) detail=str(node,"lastAssistantMessage");
        if (!detail.isEmpty()) {
            TextView preview=w.text(detail,14,w.muted,false);
            preview.setMaxLines(2);
            preview.setEllipsize(TextUtils.TruncateAt.END);
            card.addView(preview);
        }
        return card;
    }
}
