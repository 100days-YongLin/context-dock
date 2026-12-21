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
        for (int n:new int[]{1048576,1048577,1048578}) {
            String data=PNG+Base64.getEncoder().encodeToString(java.util.Arrays.copyOf(pixel,n));
            check((imageReply(input,response(data))!=null)==(n==1048576),"byte limit "+n);
        }
        HistoryPreview cache=new HistoryPreview();
        cache.snapshot(snap,1);
        HistoryPreview.Read normal=cache.begin(target(page,node));
        HistoryPreview.Image image=cache.image(input);
        check(cache.begin(input)==null && image.current(),"image cannot consume history ticket");
        input.put("nodeId","other");
        check(cache.image(input)==null && image.current() && "n".equals(image.input.opt("nodeId")),"capture target");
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
        check(imageIds(row("").put("imageIds",new JSONArray().put(ID).put(ID).put(ID).put(ID).put(ID))).length()==0,"at most four");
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
        System.out.println("ChatImageReadTest passed "+checks+" checks");
    }
}
