package app.mindflow.mobile;

import android.util.Base64;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import java.io.ByteArrayInputStream;
import java.nio.charset.StandardCharsets;

/** A data document with no origin, base URL, scripts, links or external resources. */
final class FilePreviewHtml {
    static String encode(String passive,boolean dark) {
        String page="<!doctype html><meta charset=utf-8>"+
            "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'\">"+
            "<meta name=viewport content='width=device-width,initial-scale=1'>"+
            "<style>body{margin:20px;font:16px/1.65 sans-serif;overflow-wrap:anywhere;"+
            (dark?"color:#eee;background:#131317":"color:#17181c;background:#fff")+
            "}table{border-collapse:collapse}td,th{border:1px solid #8888;padding:6px}"+
            "blockquote{margin:12px 0;border-left:3px solid #789;padding-left:12px}"+
            "pre,code{white-space:pre-wrap;background:#8882;border-radius:5px}pre{padding:10px}</style><body>"+
            passive+"</body>";
        return Base64.encodeToString(page.getBytes(StandardCharsets.UTF_8),Base64.NO_WRAP);
    }

    @SuppressWarnings("deprecation")
    static void load(WebView view,String encoded,Runnable failed) {
        WebSettings s=view.getSettings();
        s.setJavaScriptEnabled(false);
        s.setJavaScriptCanOpenWindowsAutomatically(false);
        s.setSupportMultipleWindows(false);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setAllowFileAccessFromFileURLs(false);
        s.setAllowUniversalAccessFromFileURLs(false);
        s.setBlockNetworkLoads(true);
        s.setBlockNetworkImage(true);
        s.setLoadsImagesAutomatically(false);
        s.setDomStorageEnabled(false);
        s.setGeolocationEnabled(false);
        s.setCacheMode(WebSettings.LOAD_NO_CACHE);
        s.setBuiltInZoomControls(true);
        s.setDisplayZoomControls(false);
        view.setImportantForAutofill(WebView.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS);
        view.setSaveEnabled(false);
        view.setOnLongClickListener(v->true);
        view.setDownloadListener((url,agent,disposition,mime,size)->{});
        view.setWebViewClient(new WebViewClient(){
            @Override public boolean shouldOverrideUrlLoading(WebView v,WebResourceRequest request) { return true; }
            @Override public boolean shouldOverrideUrlLoading(WebView v,String url) { return true; }
            @Override public WebResourceResponse shouldInterceptRequest(WebView v,WebResourceRequest request) {
                // Some WebViews intercept loadData itself. Serve only our sanitized
                // document, never bytes supplied by a requested URL.
                if (request.isForMainFrame() && "data".equals(request.getUrl().getScheme())) {
                    return new WebResourceResponse("text/html","UTF-8",
                        new ByteArrayInputStream(Base64.decode(encoded,Base64.NO_WRAP)));
                }
                return new WebResourceResponse("text/plain","UTF-8",new ByteArrayInputStream(new byte[0]));
            }
            @Override public void onReceivedError(WebView v,WebResourceRequest request,WebResourceError error) {
                if (request.isForMainFrame()) failed.run();
            }
            @Override public boolean onRenderProcessGone(WebView v,RenderProcessGoneDetail detail) {
                failed.run();
                return true;
            }
        });
        view.loadData(encoded,"text/html","base64");
    }
}
