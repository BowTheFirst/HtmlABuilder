#!/usr/bin/env node
'use strict';

// Add Android's native file chooser to Nitron without replacing its existing
// WebChromeClient (which handles microphone/camera and geolocation permissions).
// Widens audio/* + extension accept lists to explicit MIME types + EXTRA_MIME_TYPES
// and forwards FileChooserParams.MODE_OPEN_MULTIPLE via Intent.EXTRA_ALLOW_MULTIPLE.
const fs = require('fs');

const target = process.argv[2] ||
  '/opt/nitron/template-src/base/MainActivity.java';
if (!fs.existsSync(target)) {
  console.error(`patch-nitron-file-chooser: file not found: ${target}`);
  process.exit(1);
}

let src = fs.readFileSync(target, 'utf8');
const marker = 'FORGE_FILE_CHOOSER_PATCH';
if (src.includes(marker)) {
  console.log('patch-nitron-file-chooser: already applied');
  process.exit(0);
}

function die(message) {
  console.error(`patch-nitron-file-chooser: ${message}`);
  process.exit(1);
}

// Ensure the Android APIs used by the file chooser are imported exactly once.
const neededImports = [
  'import android.app.Activity;',
  'import android.content.ActivityNotFoundException;',
  'import android.content.ClipData;',
  'import android.content.Intent;',
  'import android.net.Uri;',
  'import android.webkit.MimeTypeMap;',
  'import android.webkit.ValueCallback;',
  'import android.webkit.WebChromeClient;',
  'import java.util.ArrayList;',
  'import java.util.LinkedHashSet;',
  'import java.util.Locale;',
  'import java.util.Set;',
];
const importPattern = /^import\s+[\w.]+\s*;\s*$/gm;
let lastImport = null;
let importMatch;
while ((importMatch = importPattern.exec(src)) !== null) {
  lastImport = importMatch;
}
if (!lastImport) die('no Java import statements found');

const missingImports = neededImports.filter(item => !src.includes(item));
if (missingImports.length) {
  const insertAt = lastImport.index + lastImport[0].length;
  src = src.slice(0, insertAt) +
    '\n' + missingImports.join('\n') +
    src.slice(insertAt);
}

// Find the Activity class name so the nested WebChromeClient can explicitly
// call the enclosing Activity's startActivityForResult method.
const classPattern =
  /((?:public\s+)?(?:final\s+)?class\s+(\w+)\s+extends\s+[^{]+\{)/;
const classMatch = src.match(classPattern);
if (!classMatch) die('could not locate the Android Activity class declaration');
const activityClassName = classMatch[2];
const classOpenIndex = classMatch.index + classMatch[0].length;

// Do not remove or overwrite a template's existing result handler.
if (/@Override\s*(?:public|protected)\s+void\s+onActivityResult\s*\(/m.test(src)) {
  die('an onActivityResult override already exists; refusing to replace existing Activity behavior');
}

const classMembers = `
    /* ${marker} */
    private static final int FORGE_FILE_CHOOSER_REQUEST = 1001;
    private ValueCallback<Uri[]> forgeFileCallback;

    private static void forgeAddAudioMimes(Set<String> mimes) {
        mimes.add("audio/*");
        mimes.add("audio/mpeg");
        mimes.add("audio/mp3");
        mimes.add("audio/mp4");
        mimes.add("audio/m4a");
        mimes.add("audio/x-m4a");
        mimes.add("audio/wav");
        mimes.add("audio/x-wav");
        mimes.add("audio/wave");
        mimes.add("audio/ogg");
        mimes.add("application/ogg");
        mimes.add("audio/flac");
        mimes.add("audio/x-flac");
        mimes.add("audio/aac");
        mimes.add("audio/aacp");
        mimes.add("audio/opus");
        mimes.add("audio/webm");
        mimes.add("video/webm");
        mimes.add("application/octet-stream");
    }

    private static boolean forgeExpandAcceptToken(String rawToken, Set<String> mimes) {
        if (rawToken == null) return false;
        String token = rawToken.trim().toLowerCase(Locale.ROOT);
        if (token.isEmpty() || "*/*".equals(token) || "*".equals(token)) {
            return true;
        }
        if (token.startsWith("audio/")) {
            mimes.add(token);
            forgeAddAudioMimes(mimes);
            return false;
        }
        if (token.contains("/")) {
            mimes.add(token);
            if ("application/ogg".equals(token)) {
                forgeAddAudioMimes(mimes);
            } else if ("application/json".equals(token) || "text/json".equals(token)) {
                mimes.add("text/plain");
                mimes.add("application/octet-stream");
            }
            return false;
        }
        String ext = token.startsWith(".") ? token.substring(1) : token;
        if ("mp3".equals(ext) || "wav".equals(ext) || "m4a".equals(ext)
                || "ogg".equals(ext) || "oga".equals(ext) || "opus".equals(ext)
                || "flac".equals(ext) || "aac".equals(ext) || "webm".equals(ext)
                || "mid".equals(ext) || "midi".equals(ext) || "wma".equals(ext)
                || "amr".equals(ext) || "3gp".equals(ext) || "3gpp".equals(ext)) {
            forgeAddAudioMimes(mimes);
            return false;
        }
        if ("json".equals(ext)) {
            mimes.add("application/json");
            mimes.add("text/json");
            mimes.add("text/plain");
            mimes.add("application/octet-stream");
            return false;
        }
        String mapped = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
        if (mapped != null && !mapped.isEmpty()) {
            mimes.add(mapped);
            if (mapped.startsWith("audio/")) {
                forgeAddAudioMimes(mimes);
            }
        } else {
            return true;
        }
        return false;
    }

    private Intent forgeBuildFileChooserIntent(WebChromeClient.FileChooserParams params) {
        if (params != null && params.isCaptureEnabled()) {
            Intent captureIntent = params.createIntent();
            if (captureIntent != null) return captureIntent;
        }
        Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);

        boolean allowMultiple = params != null
                && params.getMode() == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE;
        if (allowMultiple) {
            intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        }

        Set<String> mimes = new LinkedHashSet<>();
        boolean wildcard = false;
        String[] acceptTypes = params != null ? params.getAcceptTypes() : null;
        if (acceptTypes == null || acceptTypes.length == 0) {
            wildcard = true;
        } else {
            for (String entry : acceptTypes) {
                if (entry == null) continue;
                String[] parts = entry.split(",");
                for (String part : parts) {
                    if (forgeExpandAcceptToken(part, mimes)) {
                        wildcard = true;
                    }
                }
            }
        }

        if (wildcard || mimes.isEmpty()) {
            intent.setType("*/*");
        } else if (mimes.size() == 1) {
            intent.setType(mimes.iterator().next());
        } else {
            intent.setType("*/*");
            intent.putExtra(Intent.EXTRA_MIME_TYPES, mimes.toArray(new String[0]));
        }
        return intent;
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == FORGE_FILE_CHOOSER_REQUEST) {
            ValueCallback<Uri[]> callback = forgeFileCallback;
            forgeFileCallback = null;
            if (callback == null) return;

            Uri[] results = null;
            if (resultCode == Activity.RESULT_OK && data != null) {
                ClipData clip = data.getClipData();
                if (clip != null && clip.getItemCount() > 0) {
                    int count = clip.getItemCount();
                    ArrayList<Uri> uriList = new ArrayList<>(count);
                    for (int i = 0; i < count; i++) {
                        Uri u = clip.getItemAt(i).getUri();
                        if (u != null) uriList.add(u);
                    }
                    if (!uriList.isEmpty()) {
                        results = uriList.toArray(new Uri[0]);
                    }
                } else if (data.getData() != null) {
                    results = new Uri[]{ data.getData() };
                } else if (data.getDataString() != null && !data.getDataString().isEmpty()) {
                    results = new Uri[]{ Uri.parse(data.getDataString()) };
                }
            }
            callback.onReceiveValue(results);
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }
`;
src = src.slice(0, classOpenIndex) + classMembers + src.slice(classOpenIndex);

// Extend Nitron's existing WebChromeClient instead of replacing it. This keeps
// its trusted-origin media permission and geolocation behavior intact.
const chromeAnchor =
  /(\b\w+\.setWebChromeClient\s*\(\s*new\s+WebChromeClient\s*\(\s*\)\s*\{)/g;
const chromeMatches = [...src.matchAll(chromeAnchor)];
if (chromeMatches.length !== 1) {
  die(`expected one existing WebChromeClient, found ${chromeMatches.length}`);
}
const chromeMatch = chromeMatches[0];
const webViewName = chromeMatch[1].split('.')[0];

const chooserOverride = `
            @Override
            public boolean onShowFileChooser(WebView view,
                                             ValueCallback<Uri[]> callback,
                                             WebChromeClient.FileChooserParams params) {
                if (forgeFileCallback != null) {
                    forgeFileCallback.onReceiveValue(null);
                }
                forgeFileCallback = callback;
                try {
                    Intent intent = forgeBuildFileChooserIntent(params);
                    ${activityClassName}.this.startActivityForResult(
                            intent, FORGE_FILE_CHOOSER_REQUEST);
                    return true;
                } catch (ActivityNotFoundException e) {
                    try {
                        Intent fallback = new Intent(Intent.ACTION_GET_CONTENT);
                        fallback.addCategory(Intent.CATEGORY_OPENABLE);
                        fallback.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                        fallback.setType("*/*");
                        if (params != null && params.getMode() == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE) {
                            fallback.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                        }
                        ${activityClassName}.this.startActivityForResult(
                                fallback, FORGE_FILE_CHOOSER_REQUEST);
                        return true;
                    } catch (ActivityNotFoundException ignored) {
                        forgeFileCallback = null;
                        callback.onReceiveValue(null);
                        return false;
                    }
                }
            }
`;
const insertAt = chromeMatch.index + chromeMatch[0].length;
src = src.slice(0, insertAt) + chooserOverride + src.slice(insertAt);

fs.writeFileSync(target, src, 'utf8');
console.log(`patch-nitron-file-chooser: applied to ${target}`);
console.log(`  WebView: ${webViewName}`);
console.log('  Multi-select (EXTRA_ALLOW_MULTIPLE) & widened audio/JSON MIMEs enabled.');
console.log('  Existing WebChromeClient permission handlers preserved.');
