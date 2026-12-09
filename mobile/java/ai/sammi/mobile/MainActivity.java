package ai.sammi.mobile;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.net.Uri;
import android.net.http.SslCertificate;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.speech.RecognizerIntent;
import android.speech.tts.TextToSpeech;
import android.speech.tts.Voice;
import android.webkit.JavascriptInterface;
import android.webkit.SslErrorHandler;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import java.util.HashMap;
import java.util.Map;
import javax.net.ssl.HostnameVerifier;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLSocketFactory;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * S.A.M.M.I. Mobile & PC Remote.
 * A WebView hosts the HUD-style UI (assets/www); this activity provides the native bridge:
 * HTTP (no CORS / cleartext limits), Android speech recognition, text-to-speech, preferences and vibration.
 * The PC link is HTTPS with a self-signed certificate made on the PC; the app trusts exactly that certificate by its
 * SHA-256 fingerprint (from the pairing QR code), never "any certificate".
 */
public class MainActivity extends Activity {
    private static final int REQ_SPEECH = 42;
    private WebView web;
    private TextToSpeech tts;
    private boolean ttsReady = false;
    private SharedPreferences prefs;
    private final ExecutorService pool = Executors.newFixedThreadPool(4);
    /** sammi://pair?u=<pc url>&p=<pin> deep link waiting for the page to load (QR pairing). */
    private String pendingLink = null;
    private boolean pageReady = false;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().setStatusBarColor(Color.parseColor("#030812"));
        getWindow().setNavigationBarColor(Color.parseColor("#040a15"));
        prefs = getSharedPreferences("sammi", MODE_PRIVATE);

        web = new WebView(this);
        web.setBackgroundColor(Color.parseColor("#030812"));
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        // v4.6: no general file:// access; the bundled UI under file:///android_asset is always reachable regardless
        s.setAllowFileAccess(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        web.addJavascriptInterface(new Bridge(), "Native");
        web.setWebChromeClient(new WebChromeClient());
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                Uri u = req.getUrl();
                // only the app's own bundled pages may load inside the WebView (it holds the Native bridge)
                if ("file".equals(u.getScheme())) return !(u.getPath() != null && u.getPath().startsWith("/android_asset/www/"));
                if ("sammi".equals(u.getScheme())) { deliverLink(u.toString()); return true; }
                openExternal(u.toString());
                return true;
            }
            /** Pictures from the PC (<img src="https://pc/...">): allow only the PC's pinned certificate. */
            @Override
            public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                try {
                    String fp = prefs.getString("pcFp", "");
                    Uri u = Uri.parse(error.getUrl()), pc = Uri.parse(prefs.getString("pcUrl", ""));
                    Bundle b = SslCertificate.saveState(error.getCertificate());
                    byte[] der = b == null ? null : b.getByteArray("x509-certificate");
                    if (!fp.isEmpty() && der != null && u.getHost() != null && u.getHost().equals(pc.getHost()) && u.getPort() == pc.getPort() && sha256Hex(der).equalsIgnoreCase(fp)) { handler.proceed(); return; }
                } catch (Exception ignored) { }
                handler.cancel();
            }
            @Override
            public void onPageFinished(WebView view, String url) { pageReady = true; if (pendingLink != null) { String l = pendingLink; pendingLink = null; deliverLink(l); } }
        });
        setContentView(web);
        captureLink(getIntent());
        web.loadUrl("file:///android_asset/www/index.html");

        tts = new TextToSpeech(this, status -> ttsReady = status == TextToSpeech.SUCCESS);
    }

    @Override
    protected void onNewIntent(Intent intent) { super.onNewIntent(intent); setIntent(intent); captureLink(intent); if (pageReady && pendingLink != null) { String l = pendingLink; pendingLink = null; deliverLink(l); } }

    private void captureLink(Intent intent) {
        if (intent == null || intent.getData() == null) return;
        Uri d = intent.getData();
        if ("sammi".equals(d.getScheme())) pendingLink = d.toString();
    }

    private void deliverLink(String link) { js("window.__pairLink && window.__pairLink(" + JSONObject.quote(link) + ")"); }

    private void js(final String code) {
        runOnUiThread(() -> { if (web != null) web.evaluateJavascript(code, null); });
    }

    /** Hand a web link to the browser. Only http(s) and mailto: no intent:, file:, content: or other app schemes. */
    private void openExternal(String url) {
        try {
            Uri u = Uri.parse(url);
            String sc = u.getScheme() == null ? "" : u.getScheme().toLowerCase(Locale.ROOT);
            if (!sc.equals("http") && !sc.equals("https") && !sc.equals("mailto")) return;
            Intent i = new Intent(Intent.ACTION_VIEW, u);
            i.addCategory(Intent.CATEGORY_BROWSABLE);
            startActivity(i);
        } catch (Exception ignored) { }
    }

    private float prefFloat(String key, float def) {
        try { String s = prefs.getString(key, ""); return s.isEmpty() ? def : Float.parseFloat(s); } catch (Exception e) { return def; }
    }

    /** Prefer an offline female voice for the locale (Google TTS ids such as en-us-x-sfg / tpf / iob are female). */
    private Voice pickFemaleVoice(Locale loc) {
        try {
            Set<Voice> voices = tts.getVoices();
            if (voices == null) return null;
            Voice best = null; int bestScore = -1;
            for (Voice v : voices) {
                if (v.getLocale() == null || !v.getLocale().getLanguage().equals(loc.getLanguage())) continue;
                String n = v.getName().toLowerCase(Locale.ROOT);
                int score = 0;
                if (n.contains("female") || n.matches(".*x-(sfg|tpf|tpc|iob|iog|cxx|gba|gbc|fma).*")) score += 4;
                if (n.contains("male") && !n.contains("female")) score -= 4;
                if (!v.isNetworkConnectionRequired()) score += 2;
                if (loc.getCountry().equals(v.getLocale().getCountry())) score += 1;
                if (v.getQuality() >= Voice.QUALITY_HIGH) score += 1;
                if (score > bestScore) { bestScore = score; best = v; }
            }
            return best;
        } catch (Exception e) { return null; }
    }

    static String sha256Hex(byte[] data) throws Exception {
        byte[] h = MessageDigest.getInstance("SHA-256").digest(data);
        StringBuilder sb = new StringBuilder();
        for (byte x : h) sb.append(String.format(Locale.ROOT, "%02x", x));
        return sb.toString();
    }

    private final Map<String, SSLSocketFactory> pinned = new HashMap<>();
    /** TLS that accepts only the certificate whose SHA-256 (of its DER encoding) equals `fp`. */
    private synchronized SSLSocketFactory pinnedFactory(final String fp) throws Exception {
        SSLSocketFactory f = pinned.get(fp);
        if (f != null) return f;
        TrustManager tm = new X509TrustManager() {
            @Override public void checkClientTrusted(X509Certificate[] chain, String authType) throws CertificateException { throw new CertificateException("client certificates are not used"); }
            @Override public void checkServerTrusted(X509Certificate[] chain, String authType) throws CertificateException {
                if (chain == null || chain.length == 0) throw new CertificateException("no certificate");
                String got;
                try { got = sha256Hex(chain[0].getEncoded()); } catch (Exception e) { throw new CertificateException(e); }
                if (!got.equalsIgnoreCase(fp)) throw new CertificateException("PC certificate changed (fingerprint mismatch) — pair again with the QR code");
            }
            @Override public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
        };
        SSLContext ctx = SSLContext.getInstance("TLS");
        ctx.init(null, new TrustManager[] { tm }, new SecureRandom());
        f = ctx.getSocketFactory();
        pinned.put(fp, f);
        return f;
    }
    /** The certificate is identified by its pinned fingerprint, so the host name (a LAN IP) is not checked again. */
    private static final HostnameVerifier PIN_HOSTS = (host, session) -> true;

    private static String readAll(InputStream in) throws java.io.IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[16384];
        int n;
        while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
        in.close();
        return out.toString("UTF-8");
    }

    /** Methods callable from JavaScript as window.Native.* */
    public class Bridge {
        @JavascriptInterface
        public void http(final String id, final String method, final String url, final String headersJson, final String body, final int timeoutMs) {
            request(id, method, url, headersJson, body, timeoutMs, null);
        }

        /** HTTPS to the PC, trusting only the certificate with this SHA-256 fingerprint. */
        @JavascriptInterface
        public void httpPinned(final String id, final String method, final String url, final String headersJson, final String body, final int timeoutMs, final String fp) {
            if (fp == null || !fp.matches("[0-9a-fA-F]{64}") || !url.startsWith("https://")) { js("window.__nativeHttp(" + JSONObject.quote(id) + ",0," + JSONObject.quote("invalid pinned request") + ")"); return; }
            request(id, method, url, headersJson, body, timeoutMs, fp);
        }

        private void request(final String id, final String method, final String url, final String headersJson, final String body, final int timeoutMs, final String fp) {
            pool.execute(() -> {
                int status = 0;
                String text;
                HttpURLConnection c = null;
                try {
                    c = (HttpURLConnection) new URL(url).openConnection();
                    if (fp != null && c instanceof HttpsURLConnection) {
                        ((HttpsURLConnection) c).setSSLSocketFactory(pinnedFactory(fp));
                        ((HttpsURLConnection) c).setHostnameVerifier(PIN_HOSTS);
                    }
                    c.setRequestMethod(method);
                    c.setConnectTimeout(Math.min(timeoutMs, 10000));
                    c.setReadTimeout(Math.max(timeoutMs, 1000));
                    JSONObject h = new JSONObject(headersJson == null || headersJson.isEmpty() ? "{}" : headersJson);
                    Iterator<String> keys = h.keys();
                    while (keys.hasNext()) { String k = keys.next(); c.setRequestProperty(k, h.getString(k)); }
                    if (body != null && !body.isEmpty() && !"GET".equals(method)) {
                        byte[] bytes = body.getBytes("UTF-8");
                        c.setDoOutput(true);
                        c.setFixedLengthStreamingMode(bytes.length);
                        try (OutputStream o = c.getOutputStream()) { o.write(bytes); }
                    }
                    status = c.getResponseCode();
                    InputStream in = status >= 400 ? c.getErrorStream() : c.getInputStream();
                    text = in == null ? "" : readAll(in);
                } catch (Exception e) {
                    status = 0;
                    text = String.valueOf(e.getMessage());
                } finally {
                    if (c != null) c.disconnect();
                }
                js("window.__nativeHttp(" + JSONObject.quote(id) + "," + status + "," + JSONObject.quote(text) + ")");
            });
        }

        @JavascriptInterface
        public void speak(String text, String lang) {
            if (!ttsReady || text == null) return;
            Locale loc = "bn".equals(lang) ? new Locale("bn", "BD") : Locale.US;
            tts.setLanguage(loc);
            Voice v = pickFemaleVoice(loc);
            if (v != null) tts.setVoice(v);
            // Sammy: lower, huskier, unhurried (defaults pitch -10 %, rate -8 %; tunable in the app's Settings)
            float pitch = prefFloat("ttsPitch", -10f), rate = prefFloat("ttsRate", -8f);
            tts.setPitch(Math.max(0.5f, 1f + pitch / 100f * 1.2f));
            tts.setSpeechRate(Math.max(0.5f, 1f + rate / 100f));
            tts.speak(text, TextToSpeech.QUEUE_ADD, null, "sammi-" + System.nanoTime());
        }

        @JavascriptInterface
        public void stopSpeak() { if (tts != null) tts.stop(); }

        @JavascriptInterface
        public void listen(final String lang) {
            runOnUiThread(() -> {
                Intent i = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
                i.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
                i.putExtra(RecognizerIntent.EXTRA_LANGUAGE, lang == null || lang.isEmpty() ? "en-US" : lang);
                i.putExtra(RecognizerIntent.EXTRA_PROMPT, "Speak to S.A.M.M.I.");
                try { startActivityForResult(i, REQ_SPEECH); }
                catch (ActivityNotFoundException e) {
                    Toast.makeText(MainActivity.this, "No speech recogniser installed (install the Google app).", Toast.LENGTH_LONG).show();
                    js("window.__nativeListen('')");
                }
            });
        }

        @JavascriptInterface
        public String getPref(String key) { return prefs.getString(key, ""); }

        @JavascriptInterface
        public void setPref(String key, String value) { prefs.edit().putString(key, value).apply(); }

        @JavascriptInterface
        public void openUrl(String url) { openExternal(url); }

        @JavascriptInterface
        public void vibrate(int ms) {
            Vibrator v = (Vibrator) getSystemService(VIBRATOR_SERVICE);
            if (v == null) return;
            if (Build.VERSION.SDK_INT >= 26) v.vibrate(VibrationEffect.createOneShot(ms, VibrationEffect.DEFAULT_AMPLITUDE));
            else v.vibrate(ms);
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != REQ_SPEECH) return;
        String text = "";
        if (resultCode == RESULT_OK && data != null) {
            ArrayList<String> r = data.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS);
            if (r != null && !r.isEmpty()) text = r.get(0);
        }
        js("window.__nativeListen(" + JSONObject.quote(text) + ")");
    }

    @Override
    public void onBackPressed() {
        web.evaluateJavascript("window.__back ? window.__back() : false", value -> {
            if (!"true".equals(value)) MainActivity.super.onBackPressed();
        });
    }

    @Override
    protected void onResume() {
        super.onResume();
        js("window.__resume && window.__resume()");
    }

    @Override
    protected void onDestroy() {
        if (tts != null) tts.shutdown();
        pool.shutdownNow();
        if (web != null) web.destroy();
        super.onDestroy();
    }
}
