package app.mindflow.mobile;

import java.util.Base64;
import org.json.JSONArray;
import org.json.JSONObject;
import static app.mindflow.mobile.WorkspaceProtocol.*;

/** Run on the host with layoutlib.jar. Synthetic metadata and bytes, no files or network. */
public final class ChatImageReadTest {
    private static final String ID="a3".repeat(32), OTHER="bc".repeat(32);
    private static final String PNG="data:image/png;base64,";
    private static final String PIXEL=PNG+"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    private static int checks;
    private static void check(boolean ok,String message) {
        if (!ok) throw new AssertionError(message);
        checks++;
    }
    private static JSONObject response(String url) throws Exception {
        return new JSONObject().put("pageId","p").put("nodeId","n").put("orcaSessionId","s")
            .put("imageId",ID).put("dataUrl",url);
    }
    private static JSONObject row(String text) throws Exception {
        return new JSONObject().put("role","user").put("kind","message").put("text",text);
    }
    public static void main(String[] args) throws Exception {
        JSONObject node=new JSONObject().put("id","n").put("orcaSessionId","s").put("host","h");
        JSONObject page=new JSONObject().put("id","p").put("nodes",new JSONArray().put(node));
        JSONObject snap=new JSONObject().put("pages",new JSONArray().put(page)).put("activePageId","p");
        JSONObject input=imageRequest(page,node,ID);
        check(input.length()==4 && ID.equals(input.opt("imageId")),"four fields");
        for (String bad:new String[]{null,"",ID.toUpperCase(),ID.substring(1),ID+"0","../file"})
            check(imageRequest(page,node,bad)==null,"invalid handle");
        check(checkedImageInput(new JSONObject(input.toString()).put("path","file"))==null,"extra input");
        check(checkedImageInput(new JSONObject(input.toString()).put("expectedSessionId",""))==null,"missing SID");
        check(imageReply(input,response(PIXEL))!=null,"PNG");
        for (String field:new String[]{"pageId","nodeId","orcaSessionId","imageId"})
            check(imageReply(input,response(PIXEL).put(field,OTHER))==null,"foreign "+field);
        check(imageReply(input,response(PIXEL).put("entries",new JSONArray()))==null,"unexpected fields");
        for (String bad:new String[]{PIXEL.replace("png","jpeg"),PIXEL.replace("png","gif"),PNG+"AAAA",PIXEL+"\n","file:///invalid"})
            check(imageReply(input,response(bad))==null,"bad format");
        byte[] pixel=Base64.getDecoder().decode(PIXEL.substring(PNG.length()));
        final int limit=5*1024*1024;
        for (int n:new int[]{1048577,limit-1,limit,limit+1,limit+2}) {
            String data=PNG+Base64.getEncoder().encodeToString(java.util.Arrays.copyOf(pixel,n));
            if (n==limit) check(response(data).toString().length()+128<IMAGE_REPLY_LIMIT,"transport envelope");
            check((imageReply(input,response(data))!=null)==(n<=limit),"byte limit "+n);
        }
        for (String bad:new String[]{PIXEL.replace("png","webp"),PIXEL.replace("png","bmp"),
                PIXEL.substring(0,PIXEL.length()-2)+"J=",PIXEL.replace("iVB","i=B"),PIXEL+"===="})
            check(imageReply(input,response(bad))==null,"invalid encoding");
        HistoryPreview cache=new HistoryPreview();
        cache.snapshot(snap,1);
        HistoryPreview.Read normal=cache.begin(target(page,node));
        HistoryPreview.Detail image=cache.detail(input);
        check(cache.begin(input)==null && image.current(),"image cannot consume history ticket");
        input.put("nodeId","other");
        check(cache.detail(input)==null && image.current() && "n".equals(image.input.opt("nodeId")),"capture target");
        JSONObject pure=row("").put("imageCount",2).put("imageIds",new JSONArray().put(ID)).put("dataUrl",PIXEL);
        JSONObject missing=row("").put("imageCount",1);
        JSONArray entries=new JSONArray().put(pure).put(missing).put(row("caption").put("imageIds",new JSONArray().put(OTHER)));
        normal.complete(new JSONObject().put("orcaSessionId","s").put("entries",entries));
        pure.getJSONArray("imageIds").put(0,OTHER);
        JSONObject preview=cache.preview(page,node,2);
        JSONArray rows=array(preview,"entries");
        check(rows.length()==3 && !preview.toString().contains("dataUrl"),"no image data in cache");
        check(imageCount(rows.getJSONObject(0))==2 && ID.equals(imageIds(rows.getJSONObject(0)).get(0)),"pure image snapshot");
        check(imageCount(rows.getJSONObject(1))==1 && imageIds(rows.getJSONObject(1)).length()==0,"count only");
        check(imageCount(rows.getJSONObject(2))==1,"optional count");
        JSONArray wire=new JSONArray(rows.toString());
        check(sameRows(wire,new JSONArray(rows.toString())),"same image handles");
        check(!sameRows(wire,new JSONArray(rows.toString().replace(ID,OTHER))),"changed image handle");
        JSONArray ten=new JSONArray();
        for (int i=0;i<10;i++) ten.put(String.valueOf(i).repeat(64));
        JSONObject album=row("").put("imageIds",ten);
        JSONArray original=new JSONArray().put(album), copy=new JSONArray(original.toString());
        check(imageIds(album).length()==10 && sameRows(original,copy),"ten images survive polling");
        cache.begin(target(page,node)).complete(new JSONObject().put("orcaSessionId","s").put("entries",original));
        check(imageIds(array(cache.preview(page,node,2),"entries").getJSONObject(0)).length()==10,"pure album preview");
        ten.put(9,OTHER);
        check(!sameRows(original,copy),"tenth handle changed");
        ten.put(ID);
        check(imageIds(album).length()==0 && !sameRows(original,new JSONArray(original.toString())),"reject eleven");
        check(imageIds(row("").put("imageIds",new JSONArray().put(7))).length()==0,"bad handle type");
        check(queuedImageCount(node.put("queuedImageCount",3))==3 && queuedImageCount(node.put("queuedImageCount","3"))==0,"integer only");
        cache.snapshot(new JSONObject(snap.toString()),3);
        check(image.current(),"unchanged polling");
        JSONObject foreign=new JSONObject(snap.toString());
        foreign.getJSONArray("pages").getJSONObject(0).getJSONArray("nodes").getJSONObject(0).put("orcaSessionId","new");
        cache.snapshot(foreign,4);
        check(!image.current(),"session rebound");
        cache.clear();
        cache.snapshot(snap,5);
        check(!image.current(),"late image after reconnect");
        String token="0123456789-ab_CD";
        node.put("runtime","direct").put("workerId","one");
        cache.clear();
        cache.snapshot(snap,6);
        JSONObject older=target(page,node).put("historyToken",token);
        JSONObject photo=imageRequest(page,node,ID).put("historyToken",token);
        for (String bad:new String[]{"",token.substring(1),"a".repeat(257),token+"/",token+"="," "+token})
            check(checkedDetailInput(target(page,node).put("historyToken",bad))==null,"invalid cursor");
        check(checkedDetailInput(target(page,node).put("historyToken","_".repeat(256)))!=null,"max cursor");
        check(checkedDetailInput(new JSONObject(older.toString()).put("path","not allowed"))==null,"no path");
        check(checkedDetailInput(new JSONObject(older.toString()).put("imageId","bad"))==null,"invalid scoped photo");
        check(cache.begin(older)==null && cache.begin(photo)==null,"not a recent-page read");
        HistoryPreview.Detail prior=cache.detail(older), oldPhoto=cache.detail(photo);
        check(prior.current() && oldPhoto.current() && token.equals(oldPhoto.input.getString("historyToken")),"bound cursor");
        JSONObject batch=new JSONObject().put("orcaSessionId","s").put("entries",new JSONArray());
        check(detailReply(older,batch)==batch && detailReply(photo,response(PIXEL))!=null,"valid detail responses");
        check(detailReply(older,response(PIXEL))==null && detailReply(photo,batch)==null,"response type swap");
        check(detailReply(older,new JSONObject(batch.toString()).put("orcaSessionId","other"))==null,"foreign batch");
        for (String key:new String[]{"pendingQuestion","files","commands","state","previous","historyToken"})
            check(detailReply(older,new JSONObject(batch.toString()).put(key,"bad"))==null,"no "+key);
        check(detailReply(older,batch.put("olderToken",token))==null,"looping cursor");
        check(detailReply(older,batch.put("olderToken","bad"))==null,"invalid next page");
        check(detailReply(older,batch.put("olderToken",OTHER))==batch,"next cursor");
        cache.snapshot(new JSONObject(snap.toString()),7);
        check(prior.current() && oldPhoto.current(),"poll does not cancel history");
        for (String key:new String[]{"workerId","archived","historical","runtime","executionPending"}) {
            JSONObject replacement=new JSONObject(snap.toString());
            JSONObject changed=array(array(replacement,"pages").getJSONObject(0),"nodes").getJSONObject(0);
            changed.put(key,key.equals("workerId")?"two":key.equals("runtime")?"orca":true);
            cache.snapshot(replacement,8);
            check(!prior.current() && !oldPhoto.current(),"lost binding "+key);
            if (!key.equals("workerId")) check(cache.detail(older)==null && cache.detail(photo)==null,"no paging "+key);
            cache.snapshot(snap,9);
            check(!prior.current() && !oldPhoto.current(),"restored binding must not revive reads");
            prior=cache.detail(older);
            oldPhoto=cache.detail(photo);
        }
        System.out.println("ChatImageReadTest passed "+checks+" checks");
    }
}
