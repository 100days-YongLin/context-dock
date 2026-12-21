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
        JSONObject row=new JSONObject().put("role","user").put("ordinal",1).put("kind","message")
            .put("text","").put("imageCount",4).put("imageIds",new JSONArray(ids));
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
        JSONObject in=inputs.get(index);
        JSONObject out=new JSONObject().put("pageId",in.get("pageId")).put("nodeId","same")
            .put("orcaSessionId","same-session").put("imageId",in.get("imageId"))
            .put("dataUrl","data:image/png;base64,"+java.util.Base64.getEncoder().encodeToString(bytes.toByteArray()));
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
            runOnMainSync(feed.pictures::close);
            result.putString("result","passed");
            finish(-1,result);
        } catch (Throwable error) {
            result.putString("failure",android.util.Log.getStackTraceString(error));
            finish(0,result);
        }
    }
}
