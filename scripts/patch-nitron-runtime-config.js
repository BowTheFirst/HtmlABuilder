#!/usr/bin/env node
'use strict';

// ─────────────────────────────────────────────────────────────────────────────
// FORGE FIX: make nitron.* runtime configuration, native Live URLs (startUrl),
// WebSettings flags (including media playback without user gesture), and deep
// links actually reach MainActivity.
//
// Root cause (Nitron 3.2.0, commit d2071302):
//
//   1. src/engines/nitronoid/manifest.ts emits every <meta-data> tag INSIDE
//      <activity>, while MainActivity reads ApplicationInfo.metaData (which
//      only exposes <application>-level <meta-data>). So EVERY runtime setting
//      silently drops back to defaults:
//        nitron.externalLinks    -> "browser"  (opens system browser!)
//        nitron.allowedHosts     -> empty
//        nitron.splashBackground -> "#FFFFFF"  (white screen!)
//
//   2. src/config.ts mergeWithDefaults() strips unknown keys from nitron.config.json
//      (such as webview.startUrl, intentFilters, webview.mixedContent, etc.).
//
//   3. MainActivity.java hardcodes loadUrl("https://appassets.androidplatform.net/index.html")
//      with a white WebView background and no HTTP 502/503 cold-start retry,
//      causing Render links (*.onrender.com) to show a white screen or get stuck
//      on the local "Continue to website" redirect page.
//
//   4. WebSettings.setMediaPlaybackRequiresUserGesture defaults to true in
//      Android WebView, blocking HTMLAudioElement.play() after async IndexedDB
//      loads or automatic track-end queue advances.
//
// Usage: node patch-nitron-runtime-config.js <nitron-root>
//   e.g. node patch-nitron-runtime-config.js /opt/nitron
// ─────────────────────────────────────────────────────────────────────────────

const fs = require('fs');
const path = require('path');

const root = process.argv[2];
if (!root) {
  console.error('Usage: node patch-nitron-runtime-config.js <nitron-root>');
  process.exit(2);
}

const configPath = path.join(root, 'src/config.ts');
const manifestPath = path.join(root, 'src/engines/nitronoid/manifest.ts');
const activityPath = path.join(root, 'template-src/base/MainActivity.java');

for (const file of [configPath, manifestPath, activityPath]) {
  if (!fs.existsSync(file)) throw new Error(`Nitron source not found: ${file}`);
}

const MARKER = 'FORGE_RUNTIME_METADATA_PATCH';

// ── 0. src/config.ts: preserve extended Forge webview / intentFilters fields ─
{
  let cfg = fs.readFileSync(configPath, 'utf8');
  if (cfg.includes(MARKER)) {
    console.log('config.ts: extended Forge fields already preserved.');
  } else {
    const webviewAnchor = `    webview: {\n      clearCacheOnStart: partial.webview?.clearCacheOnStart ?? DEFAULTS.webview!.clearCacheOnStart,\n      backButton: partial.webview?.backButton ?? DEFAULTS.webview!.backButton,\n      externalLinks: partial.webview?.externalLinks ?? DEFAULTS.webview!.externalLinks,\n      allowedHosts: partial.webview?.allowedHosts ?? DEFAULTS.webview!.allowedHosts,\n    },`;
    const webviewPos = cfg.indexOf(webviewAnchor);
    if (webviewPos >= 0) {
      const webviewReplacement = `    // ${MARKER}: preserve startUrl, mixedContent, hardwareAccelerated, domStorage, webgl, debugging, mediaPlaybackRequiresUserGesture\n    webview: {\n      ...(partial.webview || {}),\n      clearCacheOnStart: partial.webview?.clearCacheOnStart ?? DEFAULTS.webview!.clearCacheOnStart,\n      backButton: partial.webview?.backButton ?? DEFAULTS.webview!.backButton,\n      externalLinks: partial.webview?.externalLinks ?? DEFAULTS.webview!.externalLinks,\n      allowedHosts: partial.webview?.allowedHosts ?? DEFAULTS.webview!.allowedHosts,\n    } as any,`;
      cfg = cfg.slice(0, webviewPos) + webviewReplacement + cfg.slice(webviewPos + webviewAnchor.length);
    }

    const endAnchor = `    targetSdkVersion: partial.targetSdkVersion,\n  }`;
    const endPos = cfg.indexOf(endAnchor);
    if (endPos >= 0) {
      const endReplacement = `    targetSdkVersion: partial.targetSdkVersion,\n    intentFilters: Array.isArray(partial.intentFilters) ? partial.intentFilters : [],\n  } as any`;
      cfg = cfg.slice(0, endPos) + endReplacement + cfg.slice(endPos + endAnchor.length);
    }

    fs.writeFileSync(configPath, cfg, 'utf8');
    console.log('config.ts: preserved extended Forge webview & intentFilters fields.');
  }
}

// ── 1. manifest.ts: move <meta-data> under <application>, emit startUrl & deep links ─
{
  let ts = fs.readFileSync(manifestPath, 'utf8');
  if (ts.includes(MARKER)) {
    console.log('manifest.ts: runtime meta-data scope already patched.');
  } else {
    const extraMetaAnchor = `  const metaDataXml = metaDataEntries.join('\\n')`;
    const extraPos = ts.indexOf(extraMetaAnchor);
    if (extraPos >= 0) {
      const extraMetaCode = `  // Extended Forge runtime config (startUrl, webview flags, splash duration)
  const forgeStartUrl = String((config.webview as any)?.startUrl ?? '').trim()
  if (/^https?:\\/\\//i.test(forgeStartUrl)) {
    metaDataEntries.push(\`            <meta-data android:name="nitron.startUrl" android:value="\${xmlEscape(forgeStartUrl)}" />\`)
  }
  const forgeMixedContent = String((config.webview as any)?.mixedContent ?? 'always_allow')
  metaDataEntries.push(\`            <meta-data android:name="nitron.mixedContent" android:value="\${xmlEscape(forgeMixedContent)}" />\`)
  metaDataEntries.push(\`            <meta-data android:name="nitron.domStorage" android:value="\${(config.webview as any)?.domStorage !== false}" />\`)
  metaDataEntries.push(\`            <meta-data android:name="nitron.hardwareAccelerated" android:value="\${(config.webview as any)?.hardwareAccelerated !== false}" />\`)
  metaDataEntries.push(\`            <meta-data android:name="nitron.webgl" android:value="\${(config.webview as any)?.webgl !== false}" />\`)
  metaDataEntries.push(\`            <meta-data android:name="nitron.debugging" android:value="\${(config.webview as any)?.debugging !== false}" />\`)
  metaDataEntries.push(\`            <meta-data android:name="nitron.mediaPlaybackRequiresUserGesture" android:value="\${(config.webview as any)?.mediaPlaybackRequiresUserGesture === true}" />\`)
  const forgeSplashDur = Number((config.splashScreen as any)?.duration ?? 800)
  metaDataEntries.push(\`            <meta-data android:name="nitron.splashDuration" android:value="\${Number.isFinite(forgeSplashDur) ? forgeSplashDur : 800}" />\`)
  ${extraMetaAnchor}`;
      ts = ts.slice(0, extraPos) + extraMetaCode + ts.slice(extraPos + extraMetaAnchor.length);
    }

    const anchor = '\n${metaDataXml}\n        </activity>\n    </application>';
    const first = ts.indexOf(anchor);
    if (first < 0) {
      throw new Error(
        'manifest.ts: could not locate the <meta-data> block inside <activity>; ' +
        'refusing to build with an unknown Nitron revision.'
      );
    }
    if (ts.indexOf(anchor, first + anchor.length) >= 0) {
      throw new Error('manifest.ts: ambiguous <meta-data> anchor; refusing to patch.');
    }
    const replacement =
      '\n        </activity>\n\n' +
      `        <!-- ${MARKER}: nitron.* runtime config must live under <application>,\n` +
      '             because MainActivity reads ApplicationInfo.metaData. -->\n' +
      '${metaDataXml}\n    </application>';
    ts = ts.slice(0, first) + replacement + ts.slice(first + anchor.length);

    if (!ts.includes('FORGE_DEEP_LINK_INTENT_PATCH')) {
      const intentAnchor = '</intent-filter>';
      const intentPos = ts.indexOf(intentAnchor);
      if (intentPos >= 0) {
        const intentPatch = `</intent-filter>
        <!-- FORGE_DEEP_LINK_INTENT_PATCH -->
        \${Array.isArray((config as any).intentFilters) ? (config as any).intentFilters.filter((f: any) => f && (f.scheme || f.host)).map((filter: any) => \`
        <intent-filter\${filter.autoVerify ? ' android:autoVerify="true"' : ''}>
            <action android:name="android.intent.action.VIEW" />
            <category android:name="android.intent.category.DEFAULT" />
            <category android:name="android.intent.category.BROWSABLE" />
            <data\${filter.scheme ? \` android:scheme="\${xmlEscape(String(filter.scheme))}"\` : ''}\${filter.host ? \` android:host="\${xmlEscape(String(filter.host))}"\` : ''}\${filter.pathPrefix ? \` android:pathPrefix="\${xmlEscape(String(filter.pathPrefix))}"\` : ''} />
        </intent-filter>\`).join('') : ''}`;
        ts = ts.slice(0, intentPos) + intentPatch + ts.slice(intentPos + intentAnchor.length);
        console.log('manifest.ts: injected type-safe deep-link intent-filter support.');
      }
    }

    fs.writeFileSync(manifestPath, ts, 'utf8');
    console.log('manifest.ts: moved nitron.* <meta-data> into <application> scope and enabled startUrl.');
  }
}

// ── 2. MainActivity.java: native startUrl, Render cold-start retry, dual meta-data & WebSettings ─
{
  let java = fs.readFileSync(activityPath, 'utf8');
  if (java.includes(MARKER)) {
    console.log('MainActivity.java: runtime meta-data reader already patched.');
  } else {
    // A. Add runtime fields next to externalLinksMode
    const fieldsAnchor = '    private String externalLinksMode = "browser";';
    if (!java.includes(fieldsAnchor)) {
      throw new Error('MainActivity.java: externalLinksMode field not found.');
    }
    java = java.replace(
      fieldsAnchor,
      fieldsAnchor + `
    // ${MARKER}: native live-URL startUrl, WebSettings & Render cold-start overlay
    private String startUrl = null;
    private String splashBgHex = "#FFFFFF";
    private String mixedContentSetting = "always_allow";
    private boolean domStorageSetting = true;
    private boolean hardwareAcceleratedSetting = true;
    private boolean webDebuggingSetting = true;
    private boolean mediaPlaybackRequiresUserGestureSetting = false;
    private android.widget.LinearLayout forgeLiveLoadingOverlay = null;
    private android.widget.TextView forgeLiveStatusText = null;
    private android.widget.Button forgeLiveRetryBtn = null;
    private int forgeRetryCount = 0;
    private static final int FORGE_MAX_RETRIES = 8;`
    );

    // B. Hook onCreate: background color, advanced WebSettings, live overlay, startUrl entry
    const configureHook = '        configureWebView();';
    if (!java.includes(configureHook)) {
      throw new Error('MainActivity.java: configureWebView() call in onCreate not found.');
    }
    java = java.replace(
      configureHook,
      `        configureWebView();
        applyForgeAdvancedWebSettings(webView);
        applyForgeWebViewBackground();`
    );

    const loadUrlHook = '        webView.loadUrl("https://" + ASSET_HOST + "/index.html");';
    if (!java.includes(loadUrlHook)) {
      throw new Error('MainActivity.java: initial loadUrl anchor not found.');
    }
    java = java.replace(
      loadUrlHook,
      `        if (startUrl != null && !startUrl.isEmpty()) {
            setupForgeLiveOverlay();
            webView.loadUrl(startUrl);
        } else {
            webView.loadUrl("https://" + ASSET_HOST + "/index.html");
        }
        deliverForgeDeepLink(getIntent());`
    );

    // C. Update WebChromeClient permission origin checks so trusted live-URL origins can request mic/cam/geo
    const permOriginAnchor = 'if (request.getOrigin() != null && isAppOrigin(request.getOrigin().toString())) {';
    if (java.includes(permOriginAnchor)) {
      java = java.replace(permOriginAnchor, 'if (request.getOrigin() != null && (isAppOrigin(request.getOrigin().toString()) || isTrustedWebOrigin(request.getOrigin().toString()))) {');
    }
    const geoOriginAnchor = 'if (origin != null && isAppOrigin(origin)) {';
    if (java.includes(geoOriginAnchor)) {
      java = java.replace(geoOriginAnchor, 'if (origin != null && (isAppOrigin(origin) || isTrustedWebOrigin(origin))) {');
    }

    // D. Update shouldOverrideUrlLoading to allow subdomains of allowedHosts + startUrl host, and keep http/https in-app when inapp or startUrl set
    const hostCheckAnchor = '                String host = uri.getHost() == null ? "" : uri.getHost().toLowerCase();\n                if ("inapp".equals(externalLinksMode) || allowedHosts.contains(host)) {\n                    return false;\n                }';
    if (java.includes(hostCheckAnchor)) {
      java = java.replace(
        hostCheckAnchor,
        `                String host = uri.getHost() == null ? "" : uri.getHost().toLowerCase();
                if ("inapp".equals(externalLinksMode) || isHostAllowed(host)) {
                    return false;
                }`
      );
    }

    // E. Update NitronWebViewClient onPageFinished + add cold-start / Render 502-503 recovery handlers
    const pageFinishedAnchor = `        @Override
        public void onPageFinished(WebView view, String url) {
            super.onPageFinished(view, url);
            currentPageUrl = url;
            // Hide splash screen when first page finishes loading
            hideSplash();
        }`;
    if (!java.includes(pageFinishedAnchor)) {
      throw new Error('MainActivity.java: onPageFinished anchor not found.');
    }
    java = java.replace(
      pageFinishedAnchor,
      `        @Override
        public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon, boolean dummy) {}

        @Override
        public void onPageFinished(WebView view, String url) {
            super.onPageFinished(view, url);
            currentPageUrl = url;
            hideSplash();
            if (url != null && !url.startsWith("chrome-error://") && !"about:blank".equals(url)) {
                forgeRetryCount = 0;
                hideForgeLiveOverlay();
            }
        }

        @Override
        public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse errorResponse) {
            super.onReceivedHttpError(view, request, errorResponse);
            if (startUrl != null && !startUrl.isEmpty() && request != null && request.isForMainFrame() && errorResponse != null) {
                int code = errorResponse.getStatusCode();
                if (code == 502 || code == 503 || code == 504) {
                    scheduleForgeColdStartRetry("Waking up server (HTTP " + code + ")…");
                }
            }
        }

        @Override
        public void onReceivedError(WebView view, int errorCode, String description, String failingUrl) {
            super.onReceivedError(view, errorCode, description, failingUrl);
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M && startUrl != null && !startUrl.isEmpty()) {
                scheduleForgeColdStartRetry("Connecting to server (" + description + ")…");
            }
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest request, android.webkit.WebResourceError error) {
            super.onReceivedError(view, request, error);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && startUrl != null && !startUrl.isEmpty() && request != null && request.isForMainFrame()) {
                CharSequence desc = error != null ? error.getDescription() : "Network error";
                scheduleForgeColdStartRetry("Connecting to server (" + desc + ")…");
            }
        }`
    );
    // Clean up dummy signature if unneeded — simpler: don't emit invalid override! Remove dummy method cleanly:
    java = java.replace('        @Override\n        public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon, boolean dummy) {}\n\n', '');

    // F. Inject helper methods above readMetaData()
    const helperAnchor = '    private void readMetaData() {';
    if (!java.includes(helperAnchor)) {
      throw new Error('MainActivity.java: readMetaData() not found; refusing to patch an unknown template.');
    }

    const helper = `    // ${MARKER}
    // Nitron may place nitron.* <meta-data> under <activity> (ActivityInfo) or
    // under <application> (ApplicationInfo). Read both, activity scope winning.
    private Bundle forgeRuntimeMetaData(ApplicationInfo appInfo) {
        Bundle merged = new Bundle();
        if (appInfo != null && appInfo.metaData != null) {
            merged.putAll(appInfo.metaData);
        }
        try {
            android.content.pm.ActivityInfo activityInfo = getPackageManager()
                .getActivityInfo(getComponentName(), PackageManager.GET_META_DATA);
            if (activityInfo != null && activityInfo.metaData != null) {
                merged.putAll(activityInfo.metaData);
            }
        } catch (Throwable t) {
            System.err.println("Nitron: activity meta-data unavailable: " + t);
        }
        return merged;
    }

    private boolean isHostAllowed(String host) {
        if (host == null || host.isEmpty()) return false;
        String clean = host.toLowerCase();
        if (allowedHosts.contains(clean)) return true;
        for (String allowed : allowedHosts) {
            if (clean.endsWith("." + allowed)) return true;
        }
        return false;
    }

    private boolean isTrustedWebOrigin(String origin) {
        if (origin == null || origin.isEmpty()) return false;
        try {
            Uri u = Uri.parse(origin);
            String host = u.getHost();
            return ("https".equalsIgnoreCase(u.getScheme()) || "http".equalsIgnoreCase(u.getScheme()))
                && isHostAllowed(host);
        } catch (Throwable t) {
            return false;
        }
    }

    private void applyForgeWebViewBackground() {
        if (webView == null) return;
        try {
            String bg = splashBgHex;
            if ((bg == null || bg.isEmpty() || "#FFFFFF".equalsIgnoreCase(bg)) && startUrl != null && !startUrl.isEmpty()) {
                bg = "#0B0D14";
            }
            webView.setBackgroundColor(Color.parseColor(bg));
        } catch (Throwable t) {
            webView.setBackgroundColor(Color.parseColor("#0B0D14"));
        }
    }

    private void setupForgeLiveOverlay() {
        if (rootLayout == null) return;
        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                if (forgeLiveLoadingOverlay != null) return;
                forgeLiveLoadingOverlay = new android.widget.LinearLayout(MainActivity.this);
                forgeLiveLoadingOverlay.setOrientation(android.widget.LinearLayout.VERTICAL);
                forgeLiveLoadingOverlay.setGravity(Gravity.CENTER);
                forgeLiveLoadingOverlay.setPadding(64, 64, 64, 64);
                try {
                    String bg = (splashBgHex != null && !splashBgHex.isEmpty() && !"#FFFFFF".equalsIgnoreCase(splashBgHex))
                        ? splashBgHex : "#0B0D14";
                    forgeLiveLoadingOverlay.setBackgroundColor(Color.parseColor(bg));
                } catch (Throwable t) {
                    forgeLiveLoadingOverlay.setBackgroundColor(Color.parseColor("#0B0D14"));
                }

                android.widget.ProgressBar spinner = new android.widget.ProgressBar(MainActivity.this);
                forgeLiveLoadingOverlay.addView(spinner);

                forgeLiveStatusText = new android.widget.TextView(MainActivity.this);
                forgeLiveStatusText.setText("Loading app…");
                forgeLiveStatusText.setTextColor(Color.parseColor("#E4E7F1"));
                forgeLiveStatusText.setTextSize(15);
                forgeLiveStatusText.setGravity(Gravity.CENTER);
                forgeLiveStatusText.setPadding(0, 28, 0, 28);
                forgeLiveLoadingOverlay.addView(forgeLiveStatusText);

                forgeLiveRetryBtn = new android.widget.Button(MainActivity.this);
                forgeLiveRetryBtn.setText("Retry Connection");
                forgeLiveRetryBtn.setVisibility(View.GONE);
                forgeLiveRetryBtn.setOnClickListener(new View.OnClickListener() {
                    @Override
                    public void onClick(View v) {
                        forgeRetryCount = 0;
                        if (forgeLiveStatusText != null) forgeLiveStatusText.setText("Connecting to server…");
                        forgeLiveRetryBtn.setVisibility(View.GONE);
                        if (webView != null && startUrl != null) webView.loadUrl(startUrl);
                    }
                });
                forgeLiveLoadingOverlay.addView(forgeLiveRetryBtn);

                rootLayout.addView(forgeLiveLoadingOverlay, new FrameLayout.LayoutParams(
                    FrameLayout.LayoutParams.MATCH_PARENT,
                    FrameLayout.LayoutParams.MATCH_PARENT
                ));
                if (splashView != null) splashView.bringToFront();

                // If server is slow (e.g. Render cold start), explain after 3.5s and allow manual retry after 10s
                rootLayout.postDelayed(new Runnable() {
                    @Override
                    public void run() {
                        hideSplash();
                        if (forgeLiveLoadingOverlay != null && forgeLiveLoadingOverlay.getVisibility() == View.VISIBLE && forgeLiveStatusText != null) {
                            forgeLiveStatusText.setText("Waking up server (free-tier instances can take 20–40s)…");
                        }
                    }
                }, 3500);
                rootLayout.postDelayed(new Runnable() {
                    @Override
                    public void run() {
                        if (forgeLiveLoadingOverlay != null && forgeLiveLoadingOverlay.getVisibility() == View.VISIBLE && forgeLiveRetryBtn != null) {
                            forgeLiveRetryBtn.setVisibility(View.VISIBLE);
                        }
                    }
                }, 10000);
            }
        });
    }

    private void hideForgeLiveOverlay() {
        if (forgeLiveLoadingOverlay == null) return;
        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                if (forgeLiveLoadingOverlay != null) {
                    forgeLiveLoadingOverlay.setVisibility(View.GONE);
                }
            }
        });
    }

    private void scheduleForgeColdStartRetry(final String reason) {
        if (startUrl == null || startUrl.isEmpty() || webView == null) return;
        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                hideSplash();
                if (forgeLiveLoadingOverlay != null) {
                    forgeLiveLoadingOverlay.setVisibility(View.VISIBLE);
                }
                if (forgeRetryCount < FORGE_MAX_RETRIES) {
                    forgeRetryCount++;
                    if (forgeLiveStatusText != null) {
                        forgeLiveStatusText.setText(reason + " (Retry " + forgeRetryCount + "/" + FORGE_MAX_RETRIES + ")");
                    }
                    webView.postDelayed(new Runnable() {
                        @Override
                        public void run() {
                            if (webView != null && startUrl != null) {
                                webView.loadUrl(startUrl);
                            }
                        }
                    }, 3500);
                } else {
                    if (forgeLiveStatusText != null) {
                        forgeLiveStatusText.setText("Server did not respond yet. Tap Retry once the site is awake.");
                    }
                    if (forgeLiveRetryBtn != null) {
                        forgeLiveRetryBtn.setVisibility(View.VISIBLE);
                    }
                }
            }
        });
    }

    // Apply advanced WebView runtime settings & hardware acceleration
    private void applyForgeAdvancedWebSettings(WebView wv) {
        try {
            WebSettings ws = wv.getSettings();
            ws.setJavaScriptEnabled(true);
            ws.setDomStorageEnabled(domStorageSetting);
            ws.setDatabaseEnabled(domStorageSetting);
            ws.setJavaScriptCanOpenWindowsAutomatically(true);
            ws.setAllowFileAccess(true);
            ws.setAllowContentAccess(true);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.JELLY_BEAN_MR1) {
                ws.setMediaPlaybackRequiresUserGesture(mediaPlaybackRequiresUserGestureSetting);
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                if ("never".equalsIgnoreCase(mixedContentSetting)) {
                    ws.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
                } else if ("compatibility".equalsIgnoreCase(mixedContentSetting)) {
                    ws.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
                } else {
                    ws.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
                }
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.KITKAT) {
                WebView.setWebContentsDebuggingEnabled(webDebuggingSetting);
            }
            wv.setLayerType(hardwareAcceleratedSetting ? View.LAYER_TYPE_HARDWARE : View.LAYER_TYPE_SOFTWARE, null);
        } catch (Throwable t) {
            System.err.println("Forge: failed to apply advanced WebSettings: " + t);
        }
    }

    // Handle deep link URIs on cold start and hot resume
    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        deliverForgeDeepLink(intent);
    }

    private void deliverForgeDeepLink(Intent intent) {
        if (intent == null || intent.getData() == null || webView == null) return;
        final String uri = intent.getData().toString().replace("\\\\", "\\\\\\\\").replace("'", "\\\\'");
        webView.post(new Runnable() {
            @Override
            public void run() {
                String js = "try { window.dispatchEvent(new CustomEvent('forge:deep-link', { detail: { url: '" + uri + "' } })); } catch(e){}";
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.KITKAT) {
                    webView.evaluateJavascript(js, null);
                } else {
                    webView.loadUrl("javascript:" + js);
                }
            }
        });
    }

`;
    java = java.replace(helperAnchor, helper + helperAnchor);

    // G. Extend readMetaData() to also read startUrl, splashBgHex, and WebSettings flags
    const metaReadEndAnchor = '                String hosts = meta.getString("nitron.allowedHosts", "");';
    if (!java.includes(metaReadEndAnchor)) {
      throw new Error('MainActivity.java: allowedHosts read anchor not found.');
    }
    java = java.replace(
      metaReadEndAnchor,
      `                startUrl = meta.getString("nitron.startUrl", null);
                if (startUrl != null && !startUrl.trim().isEmpty()) {
                    startUrl = startUrl.trim();
                    externalLinksMode = "inapp";
                    try {
                        String startHost = Uri.parse(startUrl).getHost();
                        if (startHost != null && !startHost.isEmpty()) {
                            allowedHosts.add(startHost.toLowerCase());
                        }
                    } catch (Throwable ignored) {}
                }
                splashBgHex = meta.getString("nitron.splashBackground", "#FFFFFF");
                mixedContentSetting = meta.getString("nitron.mixedContent", "always_allow");
                domStorageSetting = meta.getBoolean("nitron.domStorage", true);
                hardwareAcceleratedSetting = meta.getBoolean("nitron.hardwareAccelerated", true);
                webDebuggingSetting = meta.getBoolean("nitron.debugging", true);
                mediaPlaybackRequiresUserGestureSetting = meta.getBoolean("nitron.mediaPlaybackRequiresUserGesture", false);
                String hosts = meta.getString("nitron.allowedHosts", "");`
    );

    // Both read sites: readMetaData() and setupSplashScreen().
    const readAnchor = '            Bundle meta = appInfo.metaData;';
    const occurrences = java.split(readAnchor).length - 1;
    if (occurrences !== 2) {
      throw new Error(
        `MainActivity.java: expected 2 meta-data read sites, found ${occurrences}; ` +
        'refusing to patch an unknown template.'
      );
    }
    java = java.split(readAnchor).join('            Bundle meta = forgeRuntimeMetaData(appInfo);');

    fs.writeFileSync(activityPath, java, 'utf8');
    console.log('MainActivity.java: native startUrl, Render cold-start recovery, runtime meta-data, WebSettings (including mediaPlaybackRequiresUserGesture=false) and deep linking configured.');
  }
}

console.log('OK: Nitron runtime configuration (startUrl, externalLinks, allowedHosts, backButton, splash, deep-links, websettings) will now be honoured.');
