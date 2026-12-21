package app.mindflow.mobile;

import android.app.Activity;
import android.app.Instrumentation;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.Rect;
import android.graphics.drawable.BitmapDrawable;
import android.os.Bundle;
import android.os.SystemClock;
import android.view.View;
import android.view.ViewGroup;
import android.widget.ImageView;
import java.io.ByteArrayOutputStream;
import java.util.ArrayList;
import java.util.List;
import java.util.function.BooleanSupplier;
import org.json.JSONArray;
import org.json.JSONObject;

/** Offline row-level regression. No account, network, storage or message transport. */
public final class PictureRowsTest extends Instrumentation {
    public static final class Host extends Activity {}
    private static final String A="a".repeat(64),B="b".repeat(64),C="c".repeat(64);
    private final List<LanClient.Callback<JSONObject>> replies=new ArrayList<>();
    private final List<JSONObject> inputs=new ArrayList<>();
    private WorkspaceFeed feed;
    private static void check(boolean ok,String message) { if (!ok) throw new AssertionError(message); }
    private void await(String reason,BooleanSupplier condition) {
        boolean[] result={false};
        for (int i=0;i<100;i++) {
            runOnMainSync(()->result[0]=condition.getAsBoolean());
            if (result[0]) return;
            SystemClock.sleep(40);
        }
        throw new AssertionError(reason);
    }

    private void show(String pageId,String... ids) throws Exception {
        JSONObject page=new JSONObject().put("id",pageId);
        JSONObject node=new JSONObject().put("id","same").put("orcaSessionId","same-session");
        JSONObject row=new JSONObject().put("role",pageId.equals("assistant")?"assistant":"user").put("ordinal",1).put("kind","message")
            .put("text","").put("imageCount",Math.max(1,ids.length)).put("imageIds",new JSONArray(ids));
        JSONObject chat=new JSONObject().put("orcaSessionId","same-session").put("entries",new JSONArray().put(row));
        runOnMainSync(()->{
            feed.pictures.bind(pageId,page,node,chat,1);
            feed.show(page,node,chat,false);
        });
        waitForIdleSync();
    }

    private void reply(int index,int color) throws Exception {
        Bitmap image=Bitmap.createBitmap(512,384,Bitmap.Config.ARGB_8888);
        image.eraseColor(color);
        ByteArrayOutputStream bytes=new ByteArrayOutputStream();
        image.compress(Bitmap.CompressFormat.PNG,100,bytes);
        deliver(index,"data:image/png;base64,"+java.util.Base64.getEncoder().encodeToString(bytes.toByteArray()));
    }

    private void deliver(int index,String url) throws Exception {
        JSONObject in=inputs.get(index);
        JSONObject out=new JSONObject().put("pageId",in.get("pageId")).put("nodeId","same")
            .put("orcaSessionId","same-session").put("imageId",in.get("imageId"))
            .put("dataUrl",url);
        runOnMainSync(()->replies.get(index).complete(out,null));
    }

    private int images(View view,int expected) {
        if (view instanceof ImageView image && image.getDrawable() instanceof BitmapDrawable d) {
            Bitmap b=d.getBitmap();
            if (b==null) return 0;
            Rect bounds=new Rect();
            return b.getWidth()<=256 && b.getPixel(0,0)==expected &&
                image.getGlobalVisibleRect(bounds) && bounds.width()==image.getWidth()?1:-100;
        }
        int count=0;
        if (view instanceof ViewGroup group)
            for (int i=0;i<group.getChildCount();i++) count+=images(group.getChildAt(i),expected);
        return count;
    }

    private static String sample(String format,int edge,int padded) {
        Bitmap bitmap=Bitmap.createBitmap(edge,edge/2,Bitmap.Config.ARGB_8888);
        bitmap.eraseColor(0xff3976c4);
        ByteArrayOutputStream data=new ByteArrayOutputStream();
        check(bitmap.compress(Bitmap.CompressFormat.valueOf(format),90,data),"encode "+format);
        bitmap.recycle();
        byte[] bytes=data.toByteArray();
        if (padded>0) bytes=java.util.Arrays.copyOf(bytes,padded);
        return "data:image/"+format.toLowerCase(java.util.Locale.ROOT)+";base64,"+
            java.util.Base64.getEncoder().encodeToString(bytes);
    }

    private static View named(View view,String name) {
        if (name.contentEquals(String.valueOf(view.getContentDescription()))) return view;
        if (view instanceof ViewGroup group)
            for (int i=0;i<group.getChildCount();i++) {
                View found=named(group.getChildAt(i),name);
                if (found!=null) return found;
            }
        return null;
    }

    private android.app.AlertDialog dialog() {
        try {
            java.lang.reflect.Field field=ChatPictures.class.getDeclaredField("dialog");
            field.setAccessible(true);
            return (android.app.AlertDialog)field.get(feed.pictures);
        } catch (Exception e) { throw new AssertionError(e); }
    }

    private boolean albumVisible() {
        for (int i=1;i<=10;i++) {
            View tile=named(feed.list,"图片 "+i+" / 10，查看大图");
            Rect bounds=new Rect();
            if (tile==null || !tile.getGlobalVisibleRect(bounds) || bounds.width()!=tile.getWidth() ||
                    bounds.height()!=tile.getHeight()) return false;
            Bitmap thumb=((BitmapDrawable)((ImageView)((ViewGroup)tile).getChildAt(0)).getDrawable()).getBitmap();
            if (Math.max(thumb.getWidth(),thumb.getHeight())>256) return false;
        }
        return true;
    }

    private void album() throws Exception {
        int base=inputs.size();
        String[] ids=new String[10];
        for (int i=0;i<10;i++) ids[i]=String.valueOf(i).repeat(64);
        show("album",ids);
        for (int i=0;i<10;i++) {
            int index=base+i;
            await("album request "+i,()->inputs.size()==index+1);
            check(ids[i].equals(inputs.get(index).get("imageId")),"order");
            switch (i) {
                case 0,9 -> deliver(index,sample("JPEG",3072,5*1024*1024));
                case 1 -> deliver(index,"data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==");
                case 2 -> deliver(index,sample("WEBP",640,0));
                default -> reply(index,0xff0000ff);
            }
        }
        await("ten complete thumbnails",this::albumVisible);
        show("album",ids);
        runOnMainSync(feed::notifyDataSetChanged);
        await("rebind without downloading again",()->albumVisible() && inputs.size()==base+10);
        runOnMainSync(()->named(feed.list,"图片 10 / 10，查看大图").performClick());
        await("sampled large preview",()->{
            if (dialog()==null) return false;
            View view=named(dialog().getWindow().getDecorView(),"图片 10 / 10");
            if (!(view instanceof ImageView image)) return false;
            int width=((BitmapDrawable)image.getDrawable()).getBitmap().getWidth();
            return width>256 && width<=1600;
        });
        runOnMainSync(()->dialog().dismiss());
        await("close preview",()->dialog()==null);
        runOnMainSync(()->named(feed.list,"图片 1 / 10，查看大图").performClick());
        await("refetch evicted original",()->inputs.size()==base+11);
        check(ids[0].equals(inputs.get(base+10).get("imageId")),"wrong original");
        deliver(base+10,sample("JPEG",1024,0));
        await("open refetched original",()->dialog()!=null && dialog().isShowing());
        show("album");
        await("revoked preview",()->dialog()==null && images(feed.list,0)==0);
        show("assistant",A);
        await("assistant request",()->inputs.size()==base+12);
        deliver(base+11,"file:///not-a-capability");
        String retry="图片 1 / 1，加载失败，点击重试";
        await("failure placeholder",()->named(feed.list,retry)!=null);
        runOnMainSync(()->named(feed.list,retry).performClick());
        await("explicit retry",()->inputs.size()==base+13);
        reply(base+12,0xff0000ff);
        await("assistant pure image",()->images(feed.list,0xff0000ff)==1);
    }

    @Override public void onCreate(Bundle args) { super.onCreate(args); start(); }
    @Override public void onStart() {
        Bundle result=new Bundle();
        try {
            Activity activity=startActivitySync(new Intent(getTargetContext(),Host.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            runOnMainSync(()->{
                feed=new WorkspaceFeed(new WorkspaceWidgets(activity),ignored->{},ignored->{});
                feed.pictures.reader=(name,input,callback)->{
                    check("mindflow.readChat".equals(name) && input.length()==4,"unexpected operation");
                    inputs.add(input);
                    replies.add(callback);
                };
                activity.setContentView(feed.list);
            });
            show("old",A);
            await("old request",()->inputs.size()==1);
            show("new",A,A,B,C);
            await("new owner",()->inputs.size()==2);
            reply(0,0xffff0000);
            reply(1,0xff0000ff);
            await("deduplicated handle",()->inputs.size()==3 && images(feed.list,0xff0000ff)==2);
            reply(2,0xff0000ff);
            await("third handle",()->inputs.size()==4);
            reply(3,0xff0000ff);
            await("four fully visible thumbnails",()->images(feed.list,0xff0000ff)==4);
            show("new",A,A,B,C);
            runOnMainSync(feed::notifyDataSetChanged);
            await("cached bind",()->images(feed.list,0xff0000ff)==4 && inputs.size()==4);
            show("new");
            await("removed handles",()->images(feed.list,0)==0);
            show("new",A);
            await("regrant must reload",()->inputs.size()==5);
            runOnMainSync(feed::clear);
            reply(4,0xffff0000);
            waitForIdleSync();
            await("stale reply",()->images(feed.list,0)==0 && inputs.size()==5);
            album();
            runOnMainSync(feed.pictures::close);
            result.putString("result","passed");
            finish(-1,result);
        } catch (Throwable error) {
            result.putString("failure",android.util.Log.getStackTraceString(error));
            finish(0,result);
        }
    }
}
