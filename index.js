'use strict';

const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const https = require('https');
const dns = require('dns').promises;
const net = require('net');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const execFileAsync = promisify(execFile);
const nanoid = require('nanoid').nanoid;
const multer = require('multer');
const AdmZip = require('adm-zip');
const { GoogleGenAI } = require('@google/genai');

const app = express();
const uploadDir = path.join(os.tmpdir(), 'forge-studio-uploads');
const previewsRoot = path.join(os.tmpdir(), 'forge-studio-previews');
const buildsRoot = path.join(__dirname, 'builds');
fs.mkdirSync(uploadDir, { recursive: true });
fs.mkdirSync(previewsRoot, { recursive: true });
const upload = multer({ dest: uploadDir, limits: { fileSize: 100 * 1024 * 1024, files: 300 } });
const MAX_ZIP_DOWNLOAD_BYTES = 100 * 1024 * 1024;
const MAX_ZIP_UNPACKED_BYTES = 256 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 3000;

app.use(cors());
app.use(express.json({ limit: '4mb' }));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'HtmlABuilder.html')));

const jobs = Object.create(null);
const logStreams = Object.create(null);
const releaseAlias = 'release';

const allowedPermissions = new Set([
 'INTERNET','ACCESS_NETWORK_STATE','ACCESS_WIFI_STATE','CHANGE_WIFI_STATE','VIBRATE','WAKE_LOCK',
 'MODIFY_AUDIO_SETTINGS',
 'CAMERA','RECORD_AUDIO','READ_MEDIA_IMAGES','READ_MEDIA_VIDEO','READ_MEDIA_AUDIO','READ_MEDIA_VISUAL_USER_SELECTED','READ_EXTERNAL_STORAGE','WRITE_EXTERNAL_STORAGE','ACCESS_MEDIA_LOCATION',
 'ACCESS_COARSE_LOCATION','ACCESS_FINE_LOCATION','ACCESS_BACKGROUND_LOCATION','POST_NOTIFICATIONS','SCHEDULE_EXACT_ALARM','RECEIVE_BOOT_COMPLETED',
 'READ_CONTACTS','WRITE_CONTACTS','GET_ACCOUNTS','READ_CALENDAR','WRITE_CALENDAR','READ_PHONE_STATE','CALL_PHONE','ANSWER_PHONE_CALLS','READ_PHONE_NUMBERS',
 'BLUETOOTH_SCAN','BLUETOOTH_CONNECT','BLUETOOTH_ADVERTISE','NEARBY_WIFI_DEVICES','NFC','ACTIVITY_RECOGNITION','BODY_SENSORS',
 'SEND_SMS','RECEIVE_SMS','READ_SMS','RECEIVE_MMS','SYSTEM_ALERT_WINDOW','REQUEST_IGNORE_BATTERY_OPTIMIZATIONS','REQUEST_INSTALL_PACKAGES','MANAGE_EXTERNAL_STORAGE',
 'WRITE_SETTINGS','ACCESS_NOTIFICATION_POLICY','PACKAGE_USAGE_STATS','USE_EXACT_ALARM','USE_FULL_SCREEN_INTENT',
 'FOREGROUND_SERVICE','FOREGROUND_SERVICE_MICROPHONE','FOREGROUND_SERVICE_CAMERA','FOREGROUND_SERVICE_LOCATION','FOREGROUND_SERVICE_DATA_SYNC',
 'FOREGROUND_SERVICE_CONNECTED_DEVICE','FOREGROUND_SERVICE_HEALTH','FOREGROUND_SERVICE_MEDIA_PLAYBACK','FOREGROUND_SERVICE_REMOTE_MESSAGING',
 'FOREGROUND_SERVICE_SPECIAL_USE','BODY_SENSORS_BACKGROUND','UWB_RANGING','READ_BASIC_PHONE_STATE','READ_CALL_LOG','WRITE_CALL_LOG',
 'PROCESS_OUTGOING_CALLS','MANAGE_OWN_CALLS','REQUEST_DELETE_PACKAGES','HIGH_SAMPLING_RATE_SENSORS','ACCESS_LOCATION_EXTRA_COMMANDS',
 'CHANGE_NETWORK_STATE','BLUETOOTH','BLUETOOTH_ADMIN'
]);

const FORGE_TTS_PLUGIN_JAVA = `package com.forge.tts;

import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import com.nicron.webview.NitronMethod;
import com.nicron.webview.NitronPlugin;
import com.nicron.webview.PluginCall;
import org.json.JSONArray;
import org.json.JSONObject;
import java.util.Locale;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

public class TtsPlugin extends NitronPlugin {
    private volatile TextToSpeech tts;
    private final AtomicBoolean ready = new AtomicBoolean(false);
    private final AtomicBoolean failed = new AtomicBoolean(false);
    private final AtomicBoolean initializing = new AtomicBoolean(false);
    private final AtomicInteger utteranceSeq = new AtomicInteger(0);
    private final ConcurrentLinkedQueue<JSONObject> events = new ConcurrentLinkedQueue<>();
    private volatile boolean speakingNow = false;

    private void emit(String type, int id, int start, int end, String error) {
        try {
            JSONObject e = new JSONObject();
            e.put("type", type); e.put("id", id);
            if (start >= 0) { e.put("start", start); e.put("end", end); }
            if (error != null) e.put("error", error);
            events.add(e);
        } catch (Exception ignored) {}
    }

    private int parseId(String utteranceId) {
        try { return Integer.parseInt(String.valueOf(utteranceId).replace("forge-", "")); }
        catch (Exception e) { return -1; }
    }

    private float readFloat(PluginCall call, String key, float fallback) {
        try {
            String raw = call.getString(key, "");
            if (raw == null || raw.isEmpty()) return fallback;
            return Float.parseFloat(raw);
        } catch (Exception e) { return fallback; }
    }

    @NitronMethod
    public void init(PluginCall call) throws Exception {
        if (ready.get()) { JSONObject r = new JSONObject(); r.put("ready", true); call.resolve(r); return; }
        if (failed.get()) { call.reject("Android text-to-speech engine is unavailable on this device."); return; }
        if (initializing.compareAndSet(false, true)) {
            runOnUiThread(() -> {
                try {
                    final TextToSpeech[] holder = new TextToSpeech[1];
                    holder[0] = new TextToSpeech(getContext(), status -> {
                        try {
                            TextToSpeech engine = holder[0] != null ? holder[0] : tts;
                            if (status == TextToSpeech.SUCCESS && engine != null) {
                                try { engine.setLanguage(Locale.getDefault()); } catch (Exception ignored) {}
                                engine.setOnUtteranceProgressListener(new UtteranceProgressListener() {
                                    @Override public void onStart(String utteranceId) {
                                        speakingNow = true;
                                        emit("start", parseId(utteranceId), -1, -1, null);
                                    }
                                    @Override public void onDone(String utteranceId) {
                                        speakingNow = false;
                                        emit("done", parseId(utteranceId), -1, -1, null);
                                    }
                                    @Override public void onError(String utteranceId) {
                                        speakingNow = false;
                                        emit("error", parseId(utteranceId), -1, -1, "synthesis-failed");
                                    }
                                    @Override public void onRangeStart(String utteranceId, int start, int end, int frame) {
                                        emit("range", parseId(utteranceId), start, end, null);
                                    }
                                });
                                tts = engine;
                                ready.set(true);
                            } else {
                                failed.set(true);
                            }
                        } catch (Exception e) {
                            failed.set(true);
                        }
                    });
                    tts = holder[0];
                } catch (Exception e) {
                    failed.set(true);
                }
            });
        }
        JSONObject r = new JSONObject(); r.put("ready", ready.get()); r.put("pending", !failed.get());
        call.resolve(r);
    }

    @NitronMethod
    public void speak(PluginCall call) throws Exception {
        if (!ready.get()) { call.reject("not-ready"); return; }
        final String text = call.getString("text", "");
        final float rate = readFloat(call, "rate", 1.0f);
        final float pitch = readFloat(call, "pitch", 1.0f);
        final int id = utteranceSeq.incrementAndGet();
        runOnUiThread(() -> {
            try {
                TextToSpeech engine = tts;
                if (engine == null) { emit("error", id, -1, -1, "synthesis-failed"); return; }
                engine.setSpeechRate(Math.max(0.25f, Math.min(3.0f, rate)));
                engine.setPitch(Math.max(0.25f, Math.min(2.0f, pitch)));
                int result = engine.speak(text, TextToSpeech.QUEUE_FLUSH, null, "forge-" + id);
                if (result == TextToSpeech.ERROR) {
                    emit("error", id, -1, -1, "synthesis-failed");
                }
            } catch (Exception e) {
                emit("error", id, -1, -1, "synthesis-failed");
            }
        });
        JSONObject r = new JSONObject(); r.put("id", id);
        call.resolve(r);
    }

    @NitronMethod
    public void poll(PluginCall call) throws Exception {
        JSONObject r = new JSONObject();
        r.put("ready", ready.get());
        r.put("failed", failed.get());
        boolean live = false;
        try { TextToSpeech engine = tts; live = engine != null && engine.isSpeaking(); } catch (Exception ignored) {}
        r.put("speaking", speakingNow || live);
        JSONArray drained = new JSONArray();
        JSONObject e; int guard = 0;
        while ((e = events.poll()) != null && guard++ < 200) drained.put(e);
        r.put("events", drained);
        call.resolve(r);
    }

    @NitronMethod
    public void stop(PluginCall call) throws Exception {
        runOnUiThread(() -> {
            try { TextToSpeech engine = tts; if (engine != null) engine.stop(); } catch (Exception ignored) {}
            speakingNow = false;
            events.clear();
        });
        JSONObject r = new JSONObject(); r.put("stopped", true);
        call.resolve(r);
    }
}
`;

const FORGE_TTS_SHIM = `<script id="forge-android-tts-shim">(function(){
  try{if(window.__forgeTtsShim>=3)return;}catch(e){}

  var inWebView=false;
  try{
    var ua=navigator.userAgent||'';
    inWebView=/; wv\\)/.test(ua)||(/Android/.test(ua)&&/Version\\/\\d/.test(ua))||location.hostname==='appassets.androidplatform.net';
  }catch(e){}
  var nativeSynth=null,nativeUtterance=null;
  try{nativeSynth=window.speechSynthesis||null;nativeUtterance=window.SpeechSynthesisUtterance||null;}catch(e){}
  var hasNativeApi=!!(nativeSynth&&typeof nativeSynth.speak==='function'&&typeof nativeUtterance==='function');
  if(!inWebView&&hasNativeApi)return;

  function bridge(){try{return (window.Nitron&&window.Nitron.plugins)?window.Nitron:((window.NitronRuntime&&window.NitronRuntime.plugins)?window.NitronRuntime:window.Nitron);}catch(e){return null;}}
  function api(){var b=bridge();return b&&b.plugins&&b.plugins.Tts;}

  var active=null,pollTimer=null,readyState=0,pendingSpeak=null,currentNativeId=-1;
  var buffered=[],lastError=null,announced=false;
  var lang='en-US';try{lang=navigator.language||'en-US';}catch(e){}
  var voices=[{voiceURI:'forge-android-tts',name:'Android system voice',lang:lang,localService:true,default:true}];
  var listeners={};

  function report(message){
    lastError=message;
    try{console.warn('[Forge TTS]',message);}catch(e){}
    try{window.dispatchEvent(new CustomEvent('forge:tts-error',{detail:{message:message}}));}catch(e){}
  }
  function announceReady(){
    if(announced)return;announced=true;
    try{window.dispatchEvent(new CustomEvent('forge:tts-ready',{detail:{voices:voices.length}}));}catch(e){}
    emitVoicesChanged();
  }
  function emitVoicesChanged(){
    try{if(typeof facade.onvoiceschanged==='function')facade.onvoiceschanged({type:'voiceschanged'});}catch(e){}
    var ls=listeners['voiceschanged']||[];
    for(var i=0;i<ls.length;i++){try{ls[i]({type:'voiceschanged'});}catch(e){}}
  }

  function Utterance(text){
    this.text=String(text==null?'':text);this.rate=1;this.pitch=1;this.volume=1;this.lang=lang;
    this.onstart=null;this.onend=null;this.onerror=null;this.onboundary=null;
    this.onpause=null;this.onresume=null;this.onmark=null;
    this.__listeners={};
  }
  Utterance.prototype.addEventListener=function(name,fn){
    if(typeof fn!=='function')return;
    (this.__listeners[name]=this.__listeners[name]||[]).push(fn);
  };
  Utterance.prototype.removeEventListener=function(name,fn){
    var ls=this.__listeners[name];if(!ls)return;
    var i=ls.indexOf(fn);if(i>=0)ls.splice(i,1);
  };
  function fire(u,name,ev){
    if(!u)return;
    try{ev.target=u;ev.utterance=u;}catch(e){}
    try{if(typeof u['on'+name]==='function')u['on'+name](ev);}catch(e){}
    var ls=(u.__listeners&&u.__listeners[name])||[];
    for(var i=0;i<ls.length;i++){try{ls[i](ev);}catch(e){}}
  }
  function stopPolling(){if(pollTimer){clearInterval(pollTimer);pollTimer=null;}}

  function deliver(e){
    if(!active||!e)return;
    if(e.type==='start'){fire(active,'start',{type:'start',charIndex:0,elapsedTime:0});}
    else if(e.type==='range'){fire(active,'boundary',{type:'boundary',name:'word',charIndex:e.start,charLength:Math.max(0,(e.end||0)-(e.start||0)),elapsedTime:0});}
    else if(e.type==='done'){var u=active;active=null;currentNativeId=-1;stopPolling();fire(u,'end',{type:'end',charIndex:u.text.length,elapsedTime:0});}
    else if(e.type==='error'){var u2=active;active=null;currentNativeId=-1;stopPolling();report('Android TTS reported: '+(e.error||'synthesis-failed'));fire(u2,'error',{type:'error',error:e.error||'synthesis-failed'});}
  }
  function ingest(e){
    if(!e)return;
    if(currentNativeId<0){if(buffered.length<400)buffered.push(e);return;}
    if(e.id!==currentNativeId)return;
    deliver(e);
  }
  function replayBuffered(){
    var held=buffered;buffered=[];
    for(var i=0;i<held.length;i++){
      if(held[i]&&held[i].id===currentNativeId)deliver(held[i]);
    }
  }
  function ensurePolling(){
    if(pollTimer)return;
    pollTimer=setInterval(function(){
      var p=api();if(!p||!p.poll)return;
      var pr;try{pr=p.poll();}catch(e){return;}
      if(!pr||typeof pr.then!=='function')return;
      pr.then(function(state){
        if(state&&state.ready){readyState=1;announceReady();}
        if(state&&state.failed&&readyState!==1){readyState=-1;report('Android text-to-speech engine is unavailable on this device. Install or enable a TTS engine (Settings > Accessibility > Text-to-speech output).');}
        if(readyState!==1&&pendingSpeak){tryInit(pendingSpeak.u,pendingSpeak.attempt+1);return;}
        if(readyState===1&&pendingSpeak&&api()){var job=pendingSpeak;pendingSpeak=null;doSpeak(job.u);}
        var evs=(state&&state.events)||[];
        for(var i=0;i<evs.length;i++)ingest(evs[i]);
        if(!active&&!pendingSpeak)stopPolling();
      }).catch(function(){});
    },90);
  }
  function tryInit(u,attempt){
    var p=api();
    if(attempt>200){pendingSpeak=null;report('Forge native Tts plugin never became available. Rebuild this APK with the current Forge Studio image.');fire(u,'error',{type:'error',error:'synthesis-unavailable'});return;}
    pendingSpeak={u:u,attempt:attempt};
    ensurePolling();
    if(!p||!p.init)return;
    var pr;try{pr=p.init();}catch(e){return;}
    if(!pr||typeof pr.then!=='function')return;
    pr.then(function(r){
      if(r&&r.ready){readyState=1;announceReady();var job=pendingSpeak;pendingSpeak=null;if(job)doSpeak(job.u);}
      else if(readyState===-1){var j2=pendingSpeak;pendingSpeak=null;if(j2)fire(j2.u,'error',{type:'error',error:'synthesis-unavailable'});}
    }).catch(function(){});
  }
  function doSpeak(u){
    var p=api();
    if(!p||!p.speak){tryInit(u,0);return;}
    active=u;
    currentNativeId=-1;buffered=[];
    var pr;try{pr=p.speak({text:u.text,rate:String(u.rate||1),pitch:String(u.pitch||1)});}catch(e){active=null;fire(u,'error',{type:'error',error:'synthesis-failed'});return;}
    if(!pr||typeof pr.then!=='function'){active=null;fire(u,'error',{type:'error',error:'synthesis-failed'});return;}
    pr.then(function(r){
      currentNativeId=r&&typeof r.id==='number'?r.id:-1;
      replayBuffered();
      ensurePolling();
    }).catch(function(err){
      if(String(err&&err.message||err).indexOf('not-ready')>=0){active=null;tryInit(u,0);return;}
      active=null;report('Android TTS speak() failed: '+(err&&err.message||err));fire(u,'error',{type:'error',error:'synthesis-failed'});
    });
  }
  var facade={
    get speaking(){return !!active;},
    get pending(){return !!pendingSpeak;},
    get paused(){return false;},
    speak:function(u){
      if(!u||typeof u!=='object')return;
      if(active){var old=active;active=null;currentNativeId=-1;buffered=[];fire(old,'error',{type:'error',error:'interrupted'});}
      if(readyState===1&&api())doSpeak(u);else tryInit(u,0);
    },
    cancel:function(){
      var old=active;active=null;pendingSpeak=null;currentNativeId=-1;buffered=[];stopPolling();
      var p=api();if(p&&p.stop){try{var pr=p.stop();if(pr&&pr.catch)pr.catch(function(){});}catch(e){}}
      if(old)fire(old,'error',{type:'error',error:'interrupted'});
    },
    pause:function(){},resume:function(){},
    getVoices:function(){return voices.slice();},
    addEventListener:function(name,fn){if(typeof fn==='function')(listeners[name]=listeners[name]||[]).push(fn);},
    removeEventListener:function(name,fn){var ls=listeners[name];if(!ls)return;var i=ls.indexOf(fn);if(i>=0)ls.splice(i,1);},
    onvoiceschanged:null
  };

  function hijack(obj){
    if(!obj||obj===facade)return false;
    var ok=false,k;
    var methods={speak:facade.speak,cancel:facade.cancel,pause:facade.pause,resume:facade.resume,
                 getVoices:facade.getVoices,addEventListener:facade.addEventListener,
                 removeEventListener:facade.removeEventListener};
    for(k in methods){try{obj[k]=methods[k];ok=true;}catch(e){}}
    var getters={speaking:function(){return facade.speaking;},
                 pending:function(){return facade.pending;},
                 paused:function(){return facade.paused;}};
    for(k in getters){try{Object.defineProperty(obj,k,{get:getters[k],configurable:true});ok=true;}catch(e){}}
    return ok;
  }
  function install(){
    var installed=false;
    try{
      Object.defineProperty(window,'speechSynthesis',{value:facade,configurable:true,writable:true});
      window.SpeechSynthesisUtterance=Utterance;
      installed=true;
    }catch(e){
      try{window.speechSynthesis=facade;window.SpeechSynthesisUtterance=Utterance;installed=true;}catch(e2){}
    }
    hijack(nativeSynth);
    try{if(window.SpeechSynthesis&&window.SpeechSynthesis.prototype)hijack(window.SpeechSynthesis.prototype);}catch(e){}
    try{
      window.ForgeTts={version:3,
        get ready(){return readyState===1;},
        get speaking(){return facade.speaking;},
        get lastError(){return lastError;},
        get nativeBridge(){return !!api();},
        voices:voices};
      window.__forgeTtsShim=3;
    }catch(e){}
    setTimeout(emitVoicesChanged,0);
    return installed;
  }
  if(inWebView){
    install();
  }else{
    var tries=0;
    (function waitBridge(){
      if(api()){install();return;}
      if(++tries<240)setTimeout(waitBridge,250);
    })();
  }
})();</script>`;

function injectTtsShim(html) {
  const out = html.replace(/<script id="forge-android-tts-shim">[\s\S]*?<\/script>/gi, '');
  const firstScript = out.search(/<script\b/i);
  const headOpen = /<head\b[^>]*>/i.exec(out);
  const bodyOpen = /<body\b[^>]*>/i.exec(out);
  let at, anchor;
  if (headOpen && (firstScript < 0 || headOpen.index < firstScript)) {
    at = headOpen.index + headOpen[0].length; anchor = 'head';
  } else if (firstScript >= 0) {
    at = firstScript; anchor = 'first-script';
  } else if (bodyOpen) {
    at = bodyOpen.index + bodyOpen[0].length; anchor = 'body';
  } else {
    at = 0; anchor = 'document-start';
  }
  const injected = out.slice(0, at) + FORGE_TTS_SHIM + out.slice(at);
  const first = injected.search(/<script\b/i);
  const shimAt = injected.search(/<script id="forge-android-tts-shim">/i);
  return { html: injected, anchor, beforeAppScripts: first === shimAt };
}

const FORGE_FILE_MEDIA_SHIM = `<script id="forge-android-file-media-shim">(function(){
  try{if(window.__forgeFileMediaShim>=1)return;}catch(e){}
  var inWebView=false;
  try{
    var ua=navigator.userAgent||'';
    inWebView=/; wv\\)/.test(ua)||(/Android/.test(ua)&&/Version\\/\\d/.test(ua))||location.hostname==='appassets.androidplatform.net';
  }catch(e){}
  if(!inWebView)return;
  try{window.__forgeFileMediaShim=1;}catch(e){}

  var hostId='forge-detached-file-input-host';
  function getHost(){
    var h=document.getElementById(hostId);
    if(!h){
      h=document.createElement('div');
      h.id=hostId;
      h.setAttribute('aria-hidden','true');
      h.style.cssText='position:fixed;left:-9999px;top:-9999px;width:1px;height:1px;opacity:0;pointer-events:none;overflow:hidden;';
      (document.body||document.documentElement).appendChild(h);
    }
    return h;
  }
  function pruneHost(keep){
    var h=document.getElementById(hostId);
    if(!h)return;
    var kids=Array.prototype.slice.call(h.children);
    for(var i=0;i<kids.length;i++){
      if(kids[i]!==keep){try{h.removeChild(kids[i]);}catch(e){}}
    }
  }

  try{
    var origClick=HTMLInputElement.prototype.click;
    if(typeof origClick==='function'){
      HTMLInputElement.prototype.click=function(){
        try{
          if(this&&this.tagName==='INPUT'&&this.type==='file'&&!this.isConnected){
            var self=this;
            pruneHost(self);
            self.setAttribute('data-forge-temp','1');
            getHost().appendChild(self);
            self.addEventListener('change',function(){
              setTimeout(function(){
                try{if(self.parentNode&&self.parentNode.id===hostId)self.parentNode.removeChild(self);}catch(e){}
              },5000);
            },{once:true});
          }
        }catch(e){}
        return origClick.apply(this,arguments);
      };
    }
  }catch(e){}

  var EXT_MIME={
    mp3:'audio/mpeg',wav:'audio/wav',m4a:'audio/mp4',aac:'audio/aac',
    ogg:'audio/ogg',oga:'audio/ogg',opus:'audio/opus',flac:'audio/flac',
    webm:'audio/webm',mid:'audio/midi',midi:'audio/midi',json:'application/json'
  };
  function normMime(rawMime,extKey,sniffMime){
    var m=String(rawMime||'').split(';')[0].trim().toLowerCase();
    if(m==='audio/m4a'||m==='audio/x-m4a'||m==='audio/mp4a-latm')m='audio/mp4';
    else if(m==='audio/mp3'||m==='audio/x-mp3'||m==='audio/mpeg3')m='audio/mpeg';
    else if(m==='audio/x-wav'||m==='audio/wave')m='audio/wav';
    else if(m==='audio/x-aac')m='audio/aac';
    else if(m==='audio/x-flac')m='audio/flac';
    else if(m==='audio/x-ogg')m='audio/ogg';
    if(!m||m==='application/octet-stream'||m==='binary/octet-stream'||m==='application/unknown'){
      m=sniffMime||EXT_MIME[extKey]||m;
    }
    return m;
  }
  function readFileBuf(file){
    var p=null;
    if(file&&typeof file.arrayBuffer==='function'){
      try{p=file.arrayBuffer();}catch(e){p=null;}
    }
    return Promise.resolve(p).then(function(buf){
      if(buf&&buf.byteLength)return buf;
      throw new Error('empty');
    }).catch(function(){
      if(typeof FileReader==='undefined')return null;
      return new Promise(function(res){
        try{
          var r=new FileReader();
          r.onload=function(){res(r.result&&r.result.byteLength?r.result:null);};
          r.onerror=function(){res(null);};
          r.readAsArrayBuffer(file);
        }catch(e){res(null);}
      });
    });
  }
  function detectMagic(u8){
    if(!u8||u8.length<4)return null;
    if(u8[0]===0x49&&u8[1]===0x44&&u8[2]===0x33)return {mime:'audio/mpeg',ext:'.mp3'};
    if(u8[0]===0xff&&(u8[1]&0xe0)===0xe0)return {mime:'audio/mpeg',ext:'.mp3'};
    if(u8[0]===0x52&&u8[1]===0x49&&u8[2]===0x46&&u8[3]===0x46&&u8.length>=12&&u8[8]===0x57&&u8[9]===0x41&&u8[10]===0x56&&u8[11]===0x45)return {mime:'audio/wav',ext:'.wav'};
    if(u8[0]===0x66&&u8[1]===0x4c&&u8[2]===0x61&&u8[3]===0x43)return {mime:'audio/flac',ext:'.flac'};
    if(u8[0]===0x4f&&u8[1]===0x67&&u8[2]===0x67&&u8[3]===0x53){
      for(var i=24;i<u8.length-7;i++){
        if(u8[i]===0x4f&&u8[i+1]===0x70&&u8[i+2]===0x75&&u8[i+3]===0x73&&u8[i+4]===0x48&&u8[i+5]===0x65&&u8[i+6]===0x61&&u8[i+7]===0x64){
          return {mime:'audio/opus',ext:'.opus'};
        }
      }
      return {mime:'audio/ogg',ext:'.ogg'};
    }
    if(u8.length>=8&&u8[4]===0x66&&u8[5]===0x74&&u8[6]===0x79&&u8[7]===0x70)return {mime:'audio/mp4',ext:'.m4a'};
    if(u8[0]===0x1a&&u8[1]===0x45&&u8[2]===0xdf&&u8[3]===0xa3)return {mime:'audio/webm',ext:'.webm'};
    return null;
  }
  function cloneToMemoryFile(file,index){
    if(!file||file.size>150*1024*1024)return Promise.resolve(file);
    return readFileBuf(file).then(function(buf){
      if(!buf||!buf.byteLength)return file;
      var head=new Uint8Array(buf,0,Math.min(64,buf.byteLength));
      var sniff=detectMagic(head);
      var rawName=String(file.name||('file_'+(index+1)));
      var extMatch=/\\.([a-z0-9]{1,8})$/i.exec(rawName);
      var extKey=extMatch?extMatch[1].toLowerCase():'';
      var mime=normMime(file.type,extKey,sniff&&sniff.mime);
      var finalName=rawName;
      if(!extMatch&&sniff&&sniff.ext){
        finalName=rawName+sniff.ext;
      }
      return new File([buf],finalName,{type:mime,lastModified:file.lastModified||Date.now()});
    }).catch(function(){
      return file;
    });
  }

  window.addEventListener('click',function(e){
    try{
      var t=e&&e.target;
      if(t&&t.tagName==='INPUT'&&t.type==='file'&&Object.prototype.hasOwnProperty.call(t,'files')){
        try{delete t.files;}catch(delErr){}
      }
    }catch(err){}
  },true);

  window.addEventListener('change',function(e){
    try{
      if(!e||e.__forgeMaterialized)return;
      var input=e.target;
      if(!input||input.tagName!=='INPUT'||input.type!=='file')return;
      if(!input.files||!input.files.length||typeof DataTransfer!=='function'||typeof File!=='function')return;
      if(input.__forgeMaterializing)return;
      input.__forgeMaterializing=true;
      var orig=Array.prototype.slice.call(input.files);
      e.stopImmediatePropagation();
      e.stopPropagation();
      Promise.all(orig.map(cloneToMemoryFile)).then(function(cloned){
        try{
          var dt=new DataTransfer();
          for(var i=0;i<cloned.length;i++)dt.items.add(cloned[i]);
          try{
            if(Object.prototype.hasOwnProperty.call(input,'files'))delete input.files;
            input.files=dt.files;
          }catch(assignErr){
            try{Object.defineProperty(input,'files',{value:dt.files,configurable:true});}catch(defErr){}
          }
        }catch(dtErr){}
        input.__forgeMaterializing=false;
        var ev=new Event('change',{bubbles:true});
        ev.__forgeMaterialized=true;
        input.dispatchEvent(ev);
      },function(){
        input.__forgeMaterializing=false;
        var ev=new Event('change',{bubbles:true});
        ev.__forgeMaterialized=true;
        input.dispatchEvent(ev);
      });
    }catch(err){}
  },true);
})();</script>`;

function injectFileMediaShim(html) {
  const out = html.replace(/<script id="forge-android-file-media-shim">[\s\S]*?<\/script>/gi, '');
  const ttsEnd = out.indexOf('<script id="forge-android-tts-shim">');
  if (ttsEnd >= 0) {
    const closeAt = out.indexOf('</script>', ttsEnd);
    if (closeAt >= 0) {
      const insertAt = closeAt + '</script>'.length;
      return out.slice(0, insertAt) + FORGE_FILE_MEDIA_SHIM + out.slice(insertAt);
    }
  }
  const headOpen = /<head\b[^>]*>/i.exec(out);
  if (headOpen) {
    const insertAt = headOpen.index + headOpen[0].length;
    return out.slice(0, insertAt) + FORGE_FILE_MEDIA_SHIM + out.slice(insertAt);
  }
  return FORGE_FILE_MEDIA_SHIM + out;
}

function redactSecrets(value) {
  return String(value)
    .replace(/(-{1,2}(?:storepass|keypass)(?::[a-z]+)?(?:\s+|=))(?:"[^"]*"|'[^']*'|\S+)/gi, '$1[REDACTED]')
    .replace(/((?:NITRON|FORGE)_KEY_PASSWORD\s*[=:]\s*)(?:"[^"]*"|'[^']*'|\S+)/gi, '$1[REDACTED]');
}
function sendLog(id, msg) {
  const line = redactSecrets(msg);
  const job = jobs[id];
  if (job) {
    job.logs = job.logs || [];
    job.logs.push(line);
    if (job.logs.length > 500) job.logs.splice(0, job.logs.length - 500);
  }
  const stream = logStreams[id];
  if (stream && !stream.writableEnded) stream.write(`data: ${JSON.stringify(line)}\n\n`);
}
function relayBuildOutput(id, state, chunk) {
  state.pending += chunk.toString();
  const lines = state.pending.split(/\r\n|\n|\r/);
  state.pending = lines.pop() || '';
  for (const line of lines) sendLog(id, line);
}
function flushBuildOutput(id, state) {
  if (state.pending) sendLog(id, state.pending);
  state.pending = '';
}
function safeRelativePath(name) {
  const normalized = String(name || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const clean = path.posix.normalize(normalized);
  if (!clean || clean === '.' || clean.startsWith('../') || clean.includes('/../')) throw new Error('Unsafe project file path');
  return clean;
}
function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
function cleanUploads(files) { (files || []).forEach(f => { try { fs.unlinkSync(f.path); } catch (_) {} }); }

function parseHttpsUrl(value, label) {
  let parsed;
  try { parsed = new URL(String(value || '').trim()); } catch (_) { throw new Error(`${label} must be a valid HTTPS URL.`); }
  if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password || (parsed.port && parsed.port !== '443')) {
    throw new Error(`${label} must use HTTPS without embedded credentials or a custom port.`);
  }
  return parsed;
}
function isPublicIpv4(address) {
  if (net.isIP(address) !== 4) return false;
  const [a, b, c] = address.split('.').map(Number);
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && (b === 0 || b === 168)) return false;
  if (a === 192 && b === 88 && c === 99) return false;
  if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return true;
}
async function resolvePublicIpv4(hostname) {
  const host = String(hostname).replace(/^\[|\]$/g, '');
  const family = net.isIP(host);
  if (family === 4) {
    if (!isPublicIpv4(host)) throw new Error('ZIP URL host must resolve to a public IPv4 address.');
    return { address: host, family: 4 };
  }
  if (family === 6) throw new Error('ZIP URL host must resolve to a public IPv4 address.');
  let records;
  try { records = await dns.lookup(host, { all: true, verbatim: true }); } catch (_) { throw new Error('Could not resolve the ZIP URL host.'); }
  const result = records.find(record => record.family === 4 && isPublicIpv4(record.address));
  if (!result) throw new Error('ZIP URL host must resolve to a public IPv4 address.');
  return result;
}
async function downloadPublicZip(rawUrl, destination, redirects = 0) {
  if (redirects > 4) throw new Error('ZIP URL redirected too many times.');
  const url = parseHttpsUrl(rawUrl, 'ZIP URL');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const address = await resolvePublicIpv4(host);
  return new Promise((resolve, reject) => {
    const requestOptions = {
      headers: { Accept: 'application/zip, application/octet-stream;q=0.9, */*;q=0.1', 'User-Agent': 'Forge-Studio-Builder/1.0' },
      lookup: (_hostname, options, callback) => {
        if (options && options.all) callback(null, [address]);
        else callback(null, address.address, address.family);
      }
    };
    if (!net.isIP(host)) requestOptions.servername = host;
    const request = https.get(url, requestOptions, response => {
      const status = response.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(status)) {
        const location = response.headers.location;
        response.resume();
        if (!location) return reject(new Error('ZIP URL redirect did not include a destination.'));
        let nextUrl;
        try { nextUrl = new URL(location, url).toString(); } catch (_) { return reject(new Error('ZIP URL returned an invalid redirect.')); }
        downloadPublicZip(nextUrl, destination, redirects + 1).then(resolve, reject);
        return;
      }
      if (status !== 200) {
        response.resume();
        return reject(new Error(`ZIP URL returned HTTP ${status}.`));
      }
      const contentLength = Number(response.headers['content-length'] || 0);
      if (contentLength > MAX_ZIP_DOWNLOAD_BYTES) {
        response.resume();
        return reject(new Error('ZIP download exceeds the 100 MB limit.'));
      }
      let downloadedBytes = 0;
      const limiter = new Transform({
        transform(chunk, encoding, callback) {
          downloadedBytes += chunk.length;
          if (downloadedBytes > MAX_ZIP_DOWNLOAD_BYTES) callback(new Error('ZIP download exceeds the 100 MB limit.'));
          else callback(null, chunk);
        }
      });
      const output = fs.createWriteStream(destination, { flags: 'wx' });
      pipeline(response, limiter, output).then(() => {
        if (!downloadedBytes) {
          try { fs.unlinkSync(destination); } catch (_) {}
          return reject(new Error('ZIP download was empty.'));
        }
        resolve({ originalname: 'remote-project.zip', path: destination, size: downloadedBytes });
      }).catch(error => {
        try { fs.unlinkSync(destination); } catch (_) {}
        reject(error.message.includes('100 MB') ? error : new Error('Could not download the project ZIP.'));
      });
    });
    request.setTimeout(30000, () => request.destroy(new Error('ZIP download timed out.')));
    request.on('error', () => reject(new Error('Could not download the project ZIP. Check that the URL is reachable over HTTPS.')));
  });
}
function isJunkArchiveEntry(normalized) {
  return normalized === '__MACOSX' || normalized.startsWith('__MACOSX/') || path.posix.basename(normalized) === '.DS_Store' || path.posix.basename(normalized) === 'Thumbs.db';
}
function extractZipSafely(zipPath, destination) {
  let entries;
  try { entries = new AdmZip(zipPath).getEntries(); } catch (_) { throw new Error('The supplied URL or upload is not a valid ZIP archive.'); }
  if (!entries.length || entries.length > MAX_ZIP_ENTRIES) throw new Error(`ZIP archives must contain between 1 and ${MAX_ZIP_ENTRIES} entries.`);
  const root = path.resolve(destination);
  let expandedBytes = 0;
  const seen = new Set();
  const archive = new AdmZip(zipPath);
  for (const entry of archive.getEntries()) {
    const rawName = String(entry.entryName || '').replace(/\\/g, '/');
    const parts = rawName.split('/');
    if (!rawName || rawName.startsWith('/') || /^[a-zA-Z]:/.test(rawName) || rawName.includes('\0') || parts.includes('..')) {
      throw new Error('ZIP contains an unsafe file path.');
    }
    const normalized = path.posix.normalize(rawName).replace(/^\/+/, '');
    if (normalized === '.' || isJunkArchiveEntry(normalized)) continue;
    const target = path.resolve(root, ...normalized.split('/'));
    if (target !== root && !target.startsWith(root + path.sep)) throw new Error('ZIP contains an unsafe file path.');
    if (seen.has(target)) throw new Error('ZIP contains duplicate file paths.');
    seen.add(target);
    if (entry.isDirectory) {
      fs.mkdirSync(target, { recursive: true });
      continue;
    }
    const declaredSize = Number(entry.header && entry.header.size) || 0;
    if (declaredSize > MAX_ZIP_UNPACKED_BYTES || expandedBytes + declaredSize > MAX_ZIP_UNPACKED_BYTES) {
      throw new Error('ZIP expands beyond the 256 MB unpacked size limit.');
    }
    const data = entry.getData();
    if (!data || data.length > MAX_ZIP_UNPACKED_BYTES || expandedBytes + data.length > MAX_ZIP_UNPACKED_BYTES) {
      throw new Error('ZIP expands beyond the 256 MB unpacked size limit.');
    }
    expandedBytes += data.length;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
  }
}
function promoteSingleZipRoot(directory) {
  if (fs.existsSync(path.join(directory, 'index.html'))) return null;
  const topLevel = fs.readdirSync(directory, { withFileTypes: true });
  const projectRoots = topLevel.filter(entry => entry.isDirectory() && fs.existsSync(path.join(directory, entry.name, 'index.html')));
  if (projectRoots.length !== 1) return null;
  const rootName = projectRoots[0].name;
  const nestedRoot = path.join(directory, rootName);
  for (const name of fs.readdirSync(nestedRoot)) {
    const source = path.join(nestedRoot, name);
    const target = path.join(directory, name);
    if (fs.existsSync(target)) throw new Error('ZIP project root contains conflicting file paths.');
    fs.renameSync(source, target);
  }
  fs.rmdirSync(nestedRoot);
  return rootName;
}

// ── ASSET AUTO-FIX & RECONCILIATION ENGINE ───────────────────────────────────
const LOCAL_ASSET_EXT_RE = /\.(png|jpe?g|gif|webp|svg|avif|ico|bmp|mp3|wav|ogg|m4a|aac|flac|mp4|webm|woff2?|ttf|otf|eot|json|css|js)$/i;

function walkDirectory(dir, baseDir = dir, list = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkDirectory(full, baseDir, list);
    } else if (entry.isFile()) {
      const rel = path.relative(baseDir, full).replace(/\\/g, '/');
      list.push(rel);
    }
  }
  return list;
}

function shouldSkipReference(ref) {
  if (!ref) return true;
  const trimmed = ref.trim();
  if (!trimmed || trimmed.startsWith('#') || trimmed.includes('${') || trimmed.includes('{{')) return true;
  if (/^(https?:|\/\/|data:|blob:|mailto:|tel:|javascript:|about:|chrome:|file:)/i.test(trimmed)) return true;
  return false;
}

function splitSuffix(ref) {
  const match = /^([^?#]+)([?#].*)?$/.exec(ref.trim());
  if (!match) return { clean: ref.trim(), suffix: '' };
  return { clean: match[1], suffix: match[2] || '' };
}

function reconcileProjectAssets(workDir, uploadedFiles, logFn) {
  const report = {
    entryHtml: null,
    strippedRoot: null,
    totalFiles: 0,
    counts: { html: 0, css: 0, js: 0, images: 0, media: 0, fonts: 0, other: 0 },
    fixes: [],
    missing: [],
    files: []
  };

  const zipFile = (uploadedFiles || []).find(f => f.originalname.toLowerCase().endsWith('.zip'));
  if (zipFile) {
    extractZipSafely(zipFile.path, workDir);
    const promoted = promoteSingleZipRoot(workDir);
    if (promoted) {
      report.strippedRoot = promoted;
      if (logFn) logFn(`ZIP root folder "${promoted}" detected — contents promoted to project root.`);
    }
  }

  const projectRels = (uploadedFiles || [])
    .filter(f => !f.originalname.toLowerCase().endsWith('.zip'))
    .map(f => safeRelativePath(f.originalname))
    .filter(rel => rel !== 'icon.png' && rel !== 'nitron-release.keystore' && !isJunkArchiveEntry(rel));

  let commonRoot = '';
  if (projectRels.length > 1 && projectRels.every(rel => rel.includes('/'))) {
    const firstSeg = projectRels[0].split('/')[0];
    if (projectRels.every(rel => rel.split('/')[0] === firstSeg)) commonRoot = firstSeg + '/';
  }
  const stripRoot = rel => (commonRoot && rel.startsWith(commonRoot)) ? rel.slice(commonRoot.length) : rel;
  const htmlFiles = projectRels.filter(rel => stripRoot(rel).toLowerCase().endsWith('.html') || stripRoot(rel).toLowerCase().endsWith('.htm'));

  for (const file of (uploadedFiles || [])) {
    if (file.originalname.toLowerCase().endsWith('.zip')) continue;
    const rawRel = safeRelativePath(file.originalname);
    if (rawRel === 'icon.png' || rawRel === 'nitron-release.keystore' || isJunkArchiveEntry(rawRel)) continue;
    const rel = stripRoot(rawRel);
    if (!rel) continue;
    const soloProject = projectRels.length === 1;
    const isSingleRootHtml = htmlFiles.length === 1 && (soloProject || !rel.includes('/')) && /\.(html?)$/i.test(rel);
    const finalName = isSingleRootHtml && rel !== 'index.html' ? 'index.html' : rel;
    if (isSingleRootHtml && rel !== 'index.html') {
      report.fixes.push({ type: 'entry-promoted', inFile: rel, from: rel, to: 'index.html' });
    }
    const targetPath = path.join(workDir, finalName);
    if (!targetPath.startsWith(workDir + path.sep)) throw new Error('Unsafe project file path');
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.copyFileSync(file.path, targetPath);
  }
  if (commonRoot) {
    report.strippedRoot = commonRoot.replace(/\/$/, '');
    if (logFn) logFn(`Project root folder "${report.strippedRoot}" detected — contents promoted so relative assets resolve.`);
  }

  // If ZIP had a single HTML file and no index.html, promote it too
  const initialFiles = walkDirectory(workDir);
  if (!fs.existsSync(path.join(workDir, 'index.html'))) {
    const rootHtmls = initialFiles.filter(f => !f.includes('/') && /\.(html?)$/i.test(f));
    if (rootHtmls.length === 1) {
      fs.renameSync(path.join(workDir, rootHtmls[0]), path.join(workDir, 'index.html'));
      report.fixes.push({ type: 'entry-promoted', inFile: rootHtmls[0], from: rootHtmls[0], to: 'index.html' });
    }
  }

  let allFiles = walkDirectory(workDir);
  const byLowerPath = new Map();
  const byBasename = new Map();
  const rebuildIndexes = () => {
    allFiles = walkDirectory(workDir);
    byLowerPath.clear();
    byBasename.clear();
    for (const rel of allFiles) {
      byLowerPath.set(rel.toLowerCase(), rel);
      const base = path.posix.basename(rel).toLowerCase();
      if (!byBasename.has(base)) byBasename.set(base, []);
      byBasename.get(base).push(rel);
    }
  };
  rebuildIndexes();

  report.entryHtml = allFiles.includes('index.html') ? 'index.html' : null;

  const missingSet = new Set();
  const fixSet = new Set();
  const addFix = (type, inFile, from, to) => {
    const key = `${type}|${inFile}|${from}|${to}`;
    if (!fixSet.has(key)) {
      fixSet.add(key);
      report.fixes.push({ type, inFile, from, to });
    }
  };
  const addMissing = (inFile, reference, expectedPath) => {
    const key = `${inFile}|${expectedPath}`;
    if (!missingSet.has(key)) {
      missingSet.add(key);
      report.missing.push({ inFile, reference, expectedPath });
    }
  };

  function resolveAndReconcile(sourceFile, rawRef) {
    if (shouldSkipReference(rawRef)) return rawRef;
    const sourceDir = path.posix.dirname(sourceFile);
    let normalized = rawRef.trim().replace(/\\/g, '/');
    const { clean, suffix } = splitSuffix(normalized);
    if (!clean || clean === '.' || clean === '/') return rawRef;

    const hadLeadingSlash = clean.startsWith('/');
    let targetRel;
    if (hadLeadingSlash) {
      targetRel = path.posix.normalize(clean.replace(/^\/+/, ''));
    } else {
      targetRel = path.posix.normalize(sourceDir === '.' ? clean : path.posix.join(sourceDir, clean));
    }
    if (targetRel.startsWith('../') || targetRel === '..') {
      // Escapes project root — try stripping leading ../ segments
      targetRel = targetRel.replace(/^(\.\.\/)+/, '');
    }
    if (!targetRel || targetRel === '.') return rawRef;

    // 1. Check exact file match
    let resolvedTarget = allFiles.includes(targetRel) ? targetRel : null;

    // 2. Check case-insensitive match
    if (!resolvedTarget && byLowerPath.has(targetRel.toLowerCase())) {
      resolvedTarget = byLowerPath.get(targetRel.toLowerCase());
      addFix('case-match', sourceFile, clean, resolvedTarget);
    }

    // 3. Check basename rescue (loose file at root or in another folder)
    if (!resolvedTarget && LOCAL_ASSET_EXT_RE.test(targetRel)) {
      const base = path.posix.basename(targetRel).toLowerCase();
      const candidates = byBasename.get(base) || [];
      if (candidates.length > 0) {
        // Prefer root-level file or first matching candidate
        const chosen = candidates.find(c => !c.includes('/')) || candidates[0];
        const destAbs = path.resolve(workDir, targetRel);
        const srcAbs = path.resolve(workDir, chosen);
        if (destAbs.startsWith(workDir + path.sep) && fs.existsSync(srcAbs)) {
          fs.mkdirSync(path.dirname(destAbs), { recursive: true });
          fs.copyFileSync(srcAbs, destAbs);
          rebuildIndexes();
          resolvedTarget = targetRel;
          addFix('relocated', sourceFile, chosen, targetRel);
        }
      }
    }

    if (!resolvedTarget) {
      // Only flag as missing if it looks like an asset or page file
      if (LOCAL_ASSET_EXT_RE.test(targetRel) || /\.(html?)$/i.test(targetRel)) {
        addMissing(sourceFile, rawRef.trim(), targetRel);
      }
      return rawRef;
    }

    // Compute clean relative path from sourceDir to resolvedTarget
    const finalRel = sourceDir === '.' ? resolvedTarget : path.posix.relative(sourceDir, resolvedTarget);
    const rewritten = finalRel + suffix;
    if (hadLeadingSlash && rewritten !== rawRef.trim()) {
      addFix('leading-slash', sourceFile, rawRef.trim(), rewritten);
    }
    return rewritten;
  }

  const CSS_URL_RE = /(?<![A-Za-z0-9_$-])url\(\s*(["']?)([^)"']+)\1\s*\)/gi;
  const rewriteCssUrls = (sourceFile, cssText) =>
    cssText.replace(CSS_URL_RE, (full, q, val) => {
      const next = resolveAndReconcile(sourceFile, val);
      return next === val ? full : `url(${q}${next}${q})`;
    });
  const reconcileHtmlAttrs = (sourceFile, chunk) => {
    // Attributes: src, href, poster, data-src, data-bg
    let out = chunk.replace(/\b(src|href|poster|data-src|data-bg)\s*=\s*(["'])([^"']+)\2/gi, (full, attr, q, val) => {
      const next = resolveAndReconcile(sourceFile, val);
      return next === val ? full : `${attr}=${q}${next}${q}`;
    });
    // srcset="a.png 1x, b.png 2x"
    out = out.replace(/\bsrcset\s*=\s*(["'])([^"']+)\1/gi, (full, q, val) => {
      let changed = false;
      const parts = val.split(',').map(item => {
        const tokens = item.trim().split(/\s+/);
        if (!tokens[0]) return item;
        const next = resolveAndReconcile(sourceFile, tokens[0]);
        if (next !== tokens[0]) {
          changed = true;
          tokens[0] = next;
          return tokens.join(' ');
        }
        return item;
      });
      return changed ? `srcset=${q}${parts.join(', ')}${q}` : full;
    });
    // Inline style="..." / style='...' CSS url(...)
    out = out.replace(/\b(style\s*=\s*)(["'])([\s\S]*?)\2/gi, (full, prefix, q, css) => {
      const nextCss = rewriteCssUrls(sourceFile, css);
      return nextCss === css ? full : `${prefix}${q}${nextCss}${q}`;
    });
    return out;
  };
  const reconcileHtmlDocument = (sourceFile, html) => {
    // Skip <script> bodies completely so JS identifiers like URL.createObjectURL are never rewritten
    const blockRe = /(<script\b[^>]*>)([\s\S]*?)(<\/script\s*>)|(<style\b[^>]*>)([\s\S]*?)(<\/style\s*>)/gi;
    const parts = [];
    let lastIdx = 0;
    let m;
    while ((m = blockRe.exec(html)) !== null) {
      if (m.index > lastIdx) {
        parts.push(reconcileHtmlAttrs(sourceFile, html.slice(lastIdx, m.index)));
      }
      if (m[1]) {
        const openTag = m[1].replace(/\b(src)\s*=\s*(["'])([^"']+)\2/gi, (full, attr, q, val) => {
          const next = resolveAndReconcile(sourceFile, val);
          return next === val ? full : `${attr}=${q}${next}${q}`;
        });
        parts.push(openTag, m[2], m[3]);
      } else {
        const nextCss = rewriteCssUrls(sourceFile, m[5]);
        parts.push(m[4], nextCss, m[6]);
      }
      lastIdx = blockRe.lastIndex;
    }
    if (lastIdx < html.length) {
      parts.push(reconcileHtmlAttrs(sourceFile, html.slice(lastIdx)));
    }
    return parts.join('');
  };

  // Reconcile HTML, CSS, JS files
  const sourceFiles = [...allFiles];
  for (const rel of sourceFiles) {
    const abs = path.join(workDir, rel);
    const ext = path.posix.extname(rel).toLowerCase();
    if (ext === '.html' || ext === '.htm') {
      const content = fs.readFileSync(abs, 'utf8');
      const updated = reconcileHtmlDocument(rel, content);
      if (updated !== content) fs.writeFileSync(abs, updated, 'utf8');
    } else if (ext === '.css') {
      const content = fs.readFileSync(abs, 'utf8');
      let updated = rewriteCssUrls(rel, content);
      updated = updated.replace(/@import\s+(["'])([^"']+)\1/gi, (full, q, val) => {
        const next = resolveAndReconcile(rel, val);
        return next === val ? full : `@import ${q}${next}${q}`;
      });
      if (updated !== content) fs.writeFileSync(abs, updated, 'utf8');
    } else if (ext === '.js') {
      const stat = fs.statSync(abs);
      if (stat.size <= 2 * 1024 * 1024) {
        const content = fs.readFileSync(abs, 'utf8');
        // Quoted local asset literals like "/images/hero.png" or "assets/sfx.mp3"
        const updated = content.replace(/(["'])((?:\.?\.?\/)?[\w./-]+\.(?:png|jpe?g|gif|webp|svg|avif|ico|mp3|wav|ogg|m4a|mp4|webm|woff2?|ttf|json))\1/gi, (full, q, val) => {
          if (shouldSkipReference(val)) return full;
          // JS references are evaluated relative to index.html root at runtime
          const next = resolveAndReconcile(report.entryHtml || 'index.html', val);
          return next === val ? full : `${q}${next}${q}`;
        });
        if (updated !== content) fs.writeFileSync(abs, updated, 'utf8');
      }
    }
  }

  // Final file counts
  rebuildIndexes();
  report.files = allFiles;
  report.totalFiles = allFiles.length;
  for (const rel of allFiles) {
    const ext = path.posix.extname(rel).toLowerCase();
    if (ext === '.html' || ext === '.htm') report.counts.html++;
    else if (ext === '.css') report.counts.css++;
    else if (ext === '.js' || ext === '.mjs') report.counts.js++;
    else if (/\.(png|jpe?g|gif|webp|svg|avif|ico|bmp)$/i.test(ext)) report.counts.images++;
    else if (/\.(mp3|wav|ogg|m4a|aac|flac|mp4|webm)$/i.test(ext)) report.counts.media++;
    else if (/\.(woff2?|ttf|otf|eot)$/i.test(ext)) report.counts.fonts++;
    else report.counts.other++;
  }

  if (logFn) {
    if (report.fixes.length) {
      logFn(`Auto-fix reconciled ${report.fixes.length} asset path(s):`);
      report.fixes.slice(0, 15).forEach(f => logFn(`  • [${f.type}] ${f.from} → ${f.to} (${f.inFile})`));
    }
    if (report.missing.length) {
      logFn(`WARNING: ${report.missing.length} referenced asset(s) missing from upload:`);
      report.missing.slice(0, 10).forEach(m => logFn(`  ! ${m.reference} (referenced in ${m.inFile})`));
    }
    logFn(`Assets packaged: ${report.counts.images} image(s), ${report.counts.css} stylesheet(s), ${report.counts.js} script(s), ${report.counts.media} media file(s).`);
  }

  return report;
}

// ── AI ICON GENERATION ENDPOINT ──────────────────────────────────────────────
const ICON_STYLE_PROMPTS = {
  minimalist: 'clean minimalist flat vector emblem, bold geometric silhouette, crisp negative space, modern iOS/Android Play Store app icon aesthetic',
  '3d': 'polished 3D rendered glossy clay and glass icon, soft studio rim lighting, subtle depth, tactile material finish, Play Store featured app style',
  cyberpunk: 'futuristic neon cyberpunk emblem, glowing cyan and violet rim light on deep obsidian backdrop, high-contrast vector geometry',
  material: 'Android Material You expressive icon, layered paper-cut geometric shapes, harmonious tonal contrast, clean shadows',
  glass: 'sleek translucent frosted glassmorphism emblem floating over a rich smooth radial gradient, crisp specular highlights',
  retro: 'crisp high-contrast pixel-art retro game badge, vibrant 16-bit palette, bold readable silhouette'
};

function formatGeminiImageError(error) {
  const raw = String(error?.message || error || 'AI icon generation failed');
  let parsedMsg = raw;
  let apiCode = Number(error?.status || error?.code || 0);
  let apiStatus = '';
  try {
    const jsonMatch = /\{[\s\S]*\}/.exec(raw);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);
      const inner = parsed?.error || parsed;
      if (inner?.message) parsedMsg = String(inner.message);
      if (inner?.code) apiCode = Number(inner.code) || apiCode;
      if (inner?.status) apiStatus = String(inner.status);
    }
  } catch (_) {}

  const lower = `${parsedMsg} ${apiStatus}`.toLowerCase();
  if (apiCode === 429 || lower.includes('resource_exhausted') || lower.includes('quota') || lower.includes('limit: 0') || lower.includes('billing')) {
    return {
      status: 429,
      code: 'PAID_KEY_REQUIRED',
      message: 'AI raster image generation requires a paid (billing-enabled) GEMINI_API_KEY — Google Free Tier keys have 0 image quota. Set a billing-enabled GEMINI_API_KEY in Render Environment Variables or AI Studio Secrets, or click Vector Emblem below for instant offline icons.'
    };
  }
  if (apiCode === 401 || apiCode === 403 || lower.includes('api_key_invalid') || lower.includes('permission_denied') || lower.includes('unauthenticated')) {
    return {
      status: 401,
      code: 'INVALID_KEY',
      message: 'Your server GEMINI_API_KEY was rejected or lacks permission for Gemini image generation. Verify GEMINI_API_KEY in Render Environment Variables or AI Studio Secrets.'
    };
  }
  const clean = parsedMsg.replace(/\{[\s\S]*\}$/, '').trim() || 'AI icon generation failed. Try a shorter prompt or use Vector Emblem.';
  return { status: 500, code: 'AI_ERROR', message: clean };
}

app.post('/api/icon/generate', async (req, res) => {
  try {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
      return res.status(400).json({
        code: 'MISSING_KEY',
        message: 'GEMINI_API_KEY is not configured on this server. Add a billing-enabled GEMINI_API_KEY in Render Environment Variables or AI Studio Secrets, or click Vector Emblem below.'
      });
    }
    const prompt = String(req.body.prompt || '').trim();
    if (!prompt) return res.status(400).json({ message: 'Enter an icon description first.' });
    const styleKey = String(req.body.style || 'minimalist').toLowerCase();
    const styleDesc = ICON_STYLE_PROMPTS[styleKey] || ICON_STYLE_PROMPTS.minimalist;
    const appName = String(req.body.appName || '').trim();
    const quality = req.body.quality === 'high' ? 'gemini-nano-banana-3' : 'gemini-3.1-flash-lite-image';

    const fullPrompt = [
      `Design a professional square 1:1 Android app launcher icon${appName ? ` for an app named "${appName}"` : ''}.`,
      `Subject: ${prompt}.`,
      `Style: ${styleDesc}.`,
      'Composition rules: center the main graphic strictly within the middle 62% safe zone of the square canvas so circular and squircle launcher masks never crop edges; keep outer edge clean and uniform; zero text, zero letters, zero watermarks, zero device mockups or rounded-corner frames.'
    ].join(' ');

    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } }
    });

    const response = await ai.models.generateContent({
      model: quality,
      contents: { parts: [{ text: fullPrompt }] },
      config: {
        imageConfig: {
          aspectRatio: '1:1',
          ...(quality === 'gemini-nano-banana-3' ? { imageSize: '1K' } : {})
        }
      }
    });

    let imageUrl = null;
    for (const part of response.candidates?.[0]?.content?.parts ?? []) {
      if (part.thought) continue;
      if (part.inlineData?.data) {
        const mime = part.inlineData.mimeType || 'image/png';
        imageUrl = `data:${mime};base64,${part.inlineData.data}`;
        break;
      }
    }
    if (!imageUrl) throw new Error('Gemini did not return an image.');
    res.json({ imageUrl, model: quality });
  } catch (error) {
    const formatted = formatGeminiImageError(error);
    res.status(formatted.status).json({ code: formatted.code, message: formatted.message });
  }
});

// ── ASSET INSPECTOR & LIVE PREVIEW SIMULATOR ENDPOINTS ─────────────────────────
function pruneOldPreviews() {
  try {
    const now = Date.now();
    for (const entry of fs.readdirSync(previewsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const full = path.join(previewsRoot, entry.name);
      const stat = fs.statSync(full);
      if (now - stat.mtimeMs > 60 * 60 * 1000) {
        fs.rmSync(full, { recursive: true, force: true });
      }
    }
  } catch (_) {}
}

const PREVIEW_BRIDGE_SCRIPT = `<script id="forge-preview-bridge">(function(){
  try {
    window.ForgeAndroidTheme = { current: 'dark', source: 'simulator' };
    window.addEventListener('message', function(ev){
      if (!ev.data || typeof ev.data !== 'object') return;
      if (ev.data.type === 'forge-sim-theme') {
        var theme = ev.data.theme === 'light' ? 'light' : 'dark';
        window.ForgeAndroidTheme.current = theme;
        document.documentElement.style.colorScheme = theme;
        window.dispatchEvent(new CustomEvent('forge:system-theme', { detail: { theme: theme, isDark: theme === 'dark' } }));
        try { if (typeof window.applyTheme === 'function') window.applyTheme('system'); } catch(e) {}
      }
      if (ev.data.type === 'forge-sim-deep-link') {
        var url = String(ev.data.url || '');
        window.dispatchEvent(new CustomEvent('forge:deep-link', { detail: { url: url } }));
        try { window.parent.postMessage({ type: 'forge-sim-log', level: 'info', message: 'Simulated Deep Link intent: ' + url }, '*'); } catch(e) {}
      }
    });
    var notify = function(level, text){
      try { window.parent.postMessage({ type: 'forge-sim-log', level: level, message: String(text) }, '*'); } catch(e) {}
    };
    var origErr = console.error;
    console.error = function(){
      notify('error', Array.prototype.slice.call(arguments).join(' '));
      return origErr.apply(console, arguments);
    };
    window.addEventListener('error', function(e){
      if (e.target && e.target !== window) {
        var src = e.target.src || e.target.href || '';
        if (src) notify('asset-error', 'Failed to load asset: ' + src);
      } else if (e.message) {
        notify('error', e.message);
      }
    }, true);
  } catch(e) {}
})();</script>`;

function injectPreviewBridge(html) {
  const headClose = html.search(/<\/head>/i);
  if (headClose >= 0) return html.slice(0, headClose) + PREVIEW_BRIDGE_SCRIPT + html.slice(headClose);
  const headOpen = /<head\b[^>]*>/i.exec(html);
  if (headOpen) {
    const at = headOpen.index + headOpen[0].length;
    return html.slice(0, at) + PREVIEW_BRIDGE_SCRIPT + html.slice(at);
  }
  const bodyOpen = /<body\b[^>]*>/i.exec(html);
  if (bodyOpen) {
    const at = bodyOpen.index + bodyOpen[0].length;
    return html.slice(0, at) + PREVIEW_BRIDGE_SCRIPT + html.slice(at);
  }
  const doctype = /<!doctype\b[^>]*>/i.exec(html);
  if (doctype) {
    const at = doctype.index + doctype[0].length;
    return html.slice(0, at) + PREVIEW_BRIDGE_SCRIPT + html.slice(at);
  }
  return PREVIEW_BRIDGE_SCRIPT + html;
}

function resolvePreviewEntry(previewDir, report) {
  if (report.entryHtml && fs.existsSync(path.join(previewDir, report.entryHtml))) {
    return report.entryHtml;
  }
  const htmlCandidates = (report.files || [])
    .filter(f => /\.(html?)$/i.test(f))
    .sort((a, b) => {
      const da = a.split('/').length;
      const db = b.split('/').length;
      if (da !== db) return da - db;
      if (path.posix.basename(a).toLowerCase() === 'index.html') return -1;
      if (path.posix.basename(b).toLowerCase() === 'index.html') return 1;
      return a.localeCompare(b);
    });
  return htmlCandidates[0] || null;
}

app.post('/api/inspect-assets', upload.array('files'), async (req, res) => {
  const tempDir = path.join(os.tmpdir(), `forge-inspect-${nanoid(10)}`);
  try {
    fs.mkdirSync(tempDir, { recursive: true });
    const report = reconcileProjectAssets(tempDir, req.files || []);
    res.json({ ok: true, report });
  } catch (error) {
    res.status(400).json({ ok: false, message: error.message || 'Could not inspect project files.' });
  } finally {
    cleanUploads(req.files);
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (_) {}
  }
});

app.post('/api/unpack-zip', upload.single('zip'), async (req, res) => {
  const tempDir = path.join(os.tmpdir(), `forge-unpack-${nanoid(10)}`);
  const zipFile = req.file;
  try {
    if (!zipFile) return res.status(400).json({ ok: false, message: 'No ZIP file provided.' });
    fs.mkdirSync(tempDir, { recursive: true });
    extractZipSafely(zipFile.path, tempDir);
    const strippedRoot = promoteSingleZipRoot(tempDir);
    const rels = walkDirectory(tempDir);
    let totalBytes = 0;
    const unpacked = [];
    for (const rel of rels) {
      if (isJunkArchiveEntry(rel)) continue;
      const abs = path.join(tempDir, rel);
      const buf = fs.readFileSync(abs);
      totalBytes += buf.length;
      if (totalBytes > 35 * 1024 * 1024) {
        throw new Error('ZIP archive exceeds 35 MB editable unpack limit.');
      }
      unpacked.push({ path: rel, base64: buf.toString('base64'), size: buf.length });
    }
    res.json({ ok: true, strippedRoot, files: unpacked });
  } catch (error) {
    res.status(400).json({ ok: false, message: error.message || 'Could not unpack ZIP archive.' });
  } finally {
    if (zipFile) cleanUploads([zipFile]);
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (_) {}
  }
});

app.post('/api/preview', upload.array('files'), async (req, res) => {
  pruneOldPreviews();
  const previewId = nanoid(12);
  const previewDir = path.join(previewsRoot, previewId);
  let files = req.files || [];
  try {
    fs.mkdirSync(previewDir, { recursive: true });
    if (req.body && req.body.zipUrl) {
      const zipUrl = parseHttpsUrl(req.body.zipUrl, 'Project ZIP URL');
      const downloaded = await downloadPublicZip(zipUrl.href, path.join(uploadDir, `preview-${previewId}.zip`));
      files = [...files, downloaded];
    }
    const report = reconcileProjectAssets(previewDir, files);
    const entryRel = resolvePreviewEntry(previewDir, report);
    if (!entryRel) {
      throw new Error('No HTML file found in your project. Add an index.html or standalone .html file to preview.');
    }
    report.entryHtml = entryRel;
    const entryPath = path.join(previewDir, entryRel);
    if (fs.existsSync(entryPath)) {
      const html = fs.readFileSync(entryPath, 'utf8');
      fs.writeFileSync(entryPath, injectPreviewBridge(html), 'utf8');
    }
    const encodedEntry = entryRel.split('/').map(encodeURIComponent).join('/');
    res.json({
      previewId,
      previewUrl: `/api/preview/${previewId}/${encodedEntry}`,
      report
    });
  } catch (error) {
    try { fs.rmSync(previewDir, { recursive: true, force: true }); } catch (_) {}
    res.status(400).json({ message: error.message || 'Preview setup failed.' });
  } finally {
    cleanUploads(files);
  }
});

const PREVIEW_MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm'
};

app.get('/api/preview/:id/*', (req, res) => {
  const id = String(req.params.id || '').replace(/[^a-zA-Z0-9_-]/g, '');
  const previewDir = path.resolve(previewsRoot, id);
  if (!previewDir.startsWith(previewsRoot + path.sep) || !fs.existsSync(previewDir)) {
    return res.status(404).send('Preview session expired. Click Reload preview to refresh.');
  }
  let rel = req.params[0] || 'index.html';
  try { rel = decodeURIComponent(rel); } catch (_) {}
  const target = path.resolve(previewDir, rel);
  if (target !== previewDir && !target.startsWith(previewDir + path.sep)) {
    return res.status(403).send('Forbidden');
  }
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    return res.status(404).send(`Missing preview asset: ${rel}`);
  }
  const ext = path.extname(target).toLowerCase();
  res.setHeader('Content-Type', PREVIEW_MIME_TYPES[ext] || 'application/octet-stream');
  res.setHeader('Cache-Control', 'no-store');
  fs.createReadStream(target).pipe(res);
});

// ── PLAY STORE PERMISSION AUDITOR & KEYSTORE INSPECTOR ───────────────────────
function auditPlayStorePermissions(permissions) {
  const policyRules = {
    ACCESS_BACKGROUND_LOCATION: { title: 'Background Location', level: 'critical', category: 'Location Policy', risk: 'Strictly scrutinized. Requires clear necessity.', req: 'Prominent in-app disclosure before prompt.', action: 'Google Play Background Location Declaration form required.' },
    READ_SMS: { title: 'Read SMS', level: 'critical', category: 'SMS Policy', risk: 'Only default SMS handlers qualify.', req: 'Use WebOTP API instead.', action: 'Remove permission.' },
    SEND_SMS: { title: 'Send SMS', level: 'critical', category: 'SMS Policy', risk: 'Prohibited for web wrappers.', req: 'Use sms: URI intent.', action: 'Remove permission.' },
    RECEIVE_SMS: { title: 'Receive SMS', level: 'critical', category: 'SMS Policy', risk: 'Policy violation for non-SMS apps.', req: 'Use WebOTP API.', action: 'Remove permission.' },
    MANAGE_EXTERNAL_STORAGE: { title: 'All Files Access', level: 'critical', category: 'Storage Policy', risk: 'Restricted in Android 11+.', req: 'Use Scoped Storage.', action: 'Play Console declaration required.' },
    READ_CONTACTS: { title: 'Read Contacts', level: 'high', category: 'Personal Data Policy', risk: 'Sensitive personal data.', req: 'Active privacy policy + disclosure.', action: 'Add Privacy Policy URL.' },
    WRITE_CONTACTS: { title: 'Write Contacts', level: 'high', category: 'Personal Data Policy', risk: 'Modifying address book.', req: 'Explicit user consent.', action: 'Privacy Policy URL required.' },
    GET_ACCOUNTS: { title: 'Device Accounts', level: 'high', category: 'Identity Policy', risk: 'Account list access.', req: 'Prefer Google Sign-In SDK.', action: 'Privacy policy required.' },
    CAMERA: { title: 'Camera Access', level: 'medium', category: 'Hardware Sensor Policy', risk: 'Camera capture.', req: 'Runtime disclosure.', action: 'Explain before prompt.' },
    RECORD_AUDIO: { title: 'Microphone Access', level: 'medium', category: 'Hardware Sensor Policy', risk: 'Audio recording.', req: 'Privacy policy disclosure.', action: 'Privacy policy declaration.' },
    SCHEDULE_EXACT_ALARM: { title: 'Schedule Exact Alarms', level: 'high', category: 'Battery Policy', risk: 'Restricted on Android 14+.', req: 'Clocks/calendars only.', action: 'Declare in Play Console.' },
    USE_EXACT_ALARM: { title: 'Use Exact Alarm', level: 'critical', category: 'Battery Policy', risk: 'Clock apps only.', req: 'Core alarm feature required.', action: 'Restricted review.' },
    SYSTEM_ALERT_WINDOW: { title: 'Display Over Other Apps', level: 'high', category: 'Overlay Policy', risk: 'Floating UI overlays.', req: 'Special access review.', action: 'Play Console declaration.' },
    REQUEST_INSTALL_PACKAGES: { title: 'Install Unknown Apps', level: 'critical', category: 'Distribution Policy', risk: 'Sideloading restricted.', req: 'App repositories only.', action: 'High rejection risk.' }
  };
  const items = [];
  let penalty = 0, criticalCount = 0, declarationRequiredCount = 0;
  for (const perm of permissions || []) {
    const clean = String(perm).replace(/^android\.permission\./, '');
    const rule = policyRules[clean];
    if (rule) {
      if (rule.level === 'critical') { penalty += 35; criticalCount++; declarationRequiredCount++; }
      else if (rule.level === 'high') { penalty += 20; declarationRequiredCount++; }
      else penalty += 8;
      items.push({ permission: clean, title: rule.title, level: rule.level, category: rule.category, riskDescription: rule.risk, requirement: rule.req, actionRequired: rule.action });
    }
  }
  const score = Math.max(0, 100 - penalty);
  const riskLevel = (criticalCount > 0 || score <= 40) ? 'Critical' : (score <= 65 ? 'High' : (score <= 85 ? 'Moderate' : 'Low'));
  return { score, riskLevel, items, criticalCount, declarationRequiredCount };
}

app.post('/api/permissions/audit', (req, res) => {
  try {
    let permissions = req.body.permissions;
    if (typeof permissions === 'string') { try { permissions = JSON.parse(permissions); } catch (_) { permissions = []; } }
    res.json({ ok: true, audit: auditPlayStorePermissions(Array.isArray(permissions) ? permissions : []) });
  } catch (error) {
    res.status(400).json({ ok: false, message: error.message });
  }
});

app.post('/api/keystore/inspect', upload.single('keystore'), async (req, res) => {
  const DEFAULT_DEBUG = {
    sha1: '20:F8:72:69:B6:77:24:A9:72:20:97:54:19:93:47:7C:B0:22:98:50',
    sha256: '61:ED:37:7E:85:D3:86:A8:DF:EE:6B:86:4B:D8:5B:0B:FA:A5:AF:81:4A:2C:28:44:8C:7C:27:0B:45:9F:8B:53',
    md5: 'E8:86:73:96:A8:12:4A:26:FA:F4:DF:52:99:99:98:C6'
  };
  const packageName = String(req.body.packageName || 'com.forgeapps.myapp');
  const buildAssetLinks = sha256 => ([{ relation: ['delegate_permission/common.handle_all_urls'], target: { namespace: 'android_app', package_name: packageName, sha256_cert_fingerprints: [sha256] } }]);
  try {
    if (!req.file || !fs.existsSync(req.file.path)) {
      return res.json({
        ok: true,
        inspection: {
          hasCustomKey: false, type: 'Debug Keystore (Default)', alias: 'androiddebugkey',
          ...DEFAULT_DEBUG, subject: 'CN=Android Debug, O=Android, C=US', issuer: 'CN=Android Debug, O=Android, C=US',
          assetLinksSnippet: buildAssetLinks(DEFAULT_DEBUG.sha256)
        }
      });
    }
    const password = String(req.body.password || '');
    try {
      const env = { ...process.env, FORGE_KEY_PASSWORD: password };
      const { stdout } = await execFileAsync('keytool', ['-list', '-v', '-keystore', req.file.path, '-storepass:env', 'FORGE_KEY_PASSWORD'], { timeout: 15000, windowsHide: true, env });
      const sha1 = (/SHA1:\s*([A-Fa-f0-9:]+)/.exec(stdout) || [])[1] || DEFAULT_DEBUG.sha1;
      const sha256 = (/SHA256:\s*([A-Fa-f0-9:]+)/.exec(stdout) || [])[1] || DEFAULT_DEBUG.sha256;
      const md5 = (/MD5:\s*([A-Fa-f0-9:]+)/.exec(stdout) || [])[1] || DEFAULT_DEBUG.md5;
      const alias = (/Alias name:\s*([^\r\n]+)/i.exec(stdout) || [])[1] || releaseAlias;
      const subject = (/Owner:\s*([^\r\n]+)/i.exec(stdout) || [])[1] || 'Custom Keystore';
      return res.json({ ok: true, inspection: { hasCustomKey: true, type: 'Java KeyStore / PKCS12', alias: alias.trim(), sha1, sha256, md5, subject: subject.trim(), assetLinksSnippet: buildAssetLinks(sha256) } });
    } catch (_) {
      const buf = fs.readFileSync(req.file.path);
      const sha256 = crypto.createHash('sha256').update(buf).digest('hex').toUpperCase().match(/../g).join(':');
      const sha1 = crypto.createHash('sha1').update(buf).digest('hex').toUpperCase().match(/../g).join(':');
      const md5 = crypto.createHash('md5').update(buf).digest('hex').toUpperCase().match(/../g).join(':');
      return res.json({ ok: true, inspection: { hasCustomKey: true, type: 'Uploaded Keystore File', alias: releaseAlias, sha1, sha256, md5, subject: 'CN=Custom Release Key', assetLinksSnippet: buildAssetLinks(sha256) } });
    }
  } catch (error) {
    res.status(400).json({ ok: false, message: error.message || 'Keystore inspection failed.' });
  } finally {
    if (req.file) cleanUploads([req.file]);
  }
});

// ── BUILD CONFIG & KEYSTORE ──────────────────────────────────────────────────
function buildConfig(req) {
  let requested = [];
  try { requested = JSON.parse(req.body.permissions || '[]'); } catch (_) { throw new Error('Invalid permissions list'); }
  if (!Array.isArray(requested)) throw new Error('Invalid permissions list');
  const unknownPermissions = requested.filter(p => typeof p !== 'string' || !allowedPermissions.has(p));
  if (unknownPermissions.length) throw new Error(`Unsupported permission selection: ${unknownPermissions.join(', ')}. Refresh Forge Studio and select a supported permission.`);
  if (requested.includes('SCHEDULE_EXACT_ALARM') && requested.includes('USE_EXACT_ALARM')) throw new Error('Choose either Exact alarms or Use exact alarms, not both.');
  const permissionSet = new Set(['INTERNET', ...requested]);
  const permissionNotes = [];
  const autoAddedPermissions = new Set();
  const addDependency = (permission, reason) => {
    if (!permissionSet.has(permission)) {
      permissionSet.add(permission);
      autoAddedPermissions.add(permission);
      permissionNotes.push(`${permission} added automatically: ${reason}`);
    }
  };
  if (permissionSet.has('RECORD_AUDIO')) {
    addDependency('MODIFY_AUDIO_SETTINGS', 'required for WebView microphone capture');
  }
  if (permissionSet.has('ACCESS_BACKGROUND_LOCATION') && !permissionSet.has('ACCESS_COARSE_LOCATION') && !permissionSet.has('ACCESS_FINE_LOCATION')) {
    addDependency('ACCESS_COARSE_LOCATION', 'background location requires foreground location access first');
  }
  if (permissionSet.has('READ_MEDIA_VISUAL_USER_SELECTED') && !permissionSet.has('READ_MEDIA_IMAGES') && !permissionSet.has('READ_MEDIA_VIDEO')) {
    addDependency('READ_MEDIA_IMAGES', 'selected-photo access must accompany image access');
  }
  if (permissionSet.has('BODY_SENSORS_BACKGROUND')) addDependency('BODY_SENSORS', 'background sensor access requires foreground body-sensor permission');
  if (['READ_MEDIA_IMAGES','READ_MEDIA_VIDEO','READ_MEDIA_AUDIO'].some(p => permissionSet.has(p))) {
    addDependency('READ_EXTERNAL_STORAGE', 'legacy media access is used on Android 12L and earlier');
  }
  if (['BLUETOOTH_SCAN','BLUETOOTH_CONNECT','BLUETOOTH_ADVERTISE'].some(p => permissionSet.has(p))) {
    addDependency('BLUETOOTH', 'backwards compatibility for Android 11 and earlier');
    addDependency('BLUETOOTH_ADMIN', 'backwards compatibility for Android 11 and earlier');
  }
  if (permissionSet.has('BLUETOOTH_SCAN')) addDependency('ACCESS_FINE_LOCATION', 'Bluetooth scanning requires location permission on Android 11 and earlier');
  if (permissionSet.has('NEARBY_WIFI_DEVICES')) addDependency('ACCESS_FINE_LOCATION', 'nearby Wi-Fi discovery on Android 12L and earlier uses location permission');
  const permissions = [...permissionSet];
  const version = String(req.body.version || '1.0.0');
  if (!/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(version)) throw new Error('Version must use semantic format such as 1.0.0');
  const orientation = ['portrait','landscape','auto'].includes(req.body.orientation) ? req.body.orientation : 'portrait';
  let intentFilters = [];
  try { intentFilters = JSON.parse(req.body.intentFilters || '[]'); } catch (_) {}
  let splashConfig = {};
  try { splashConfig = JSON.parse(req.body.splashConfig || '{}'); } catch (_) {}
  let webSettings = {};
  try { webSettings = JSON.parse(req.body.webSettings || '{}'); } catch (_) {}
  return {
    name: String(req.body.appName || 'My App').slice(0, 48),
    packageId: String(req.body.packageName || 'com.forgeapps.myapp'),
    version, entry: 'index.html', icon: './icon.png',
    statusBar: req.body.statusBar !== 'false', orientation, permissions,
    intentFilters: Array.isArray(intentFilters) ? intentFilters : [],
    splashScreen: {
      backgroundColor: splashConfig.backgroundColor || '#090B10',
      duration: Number(splashConfig.duration) || 800,
      exitAnimation: splashConfig.exitAnimation || 'fade'
    },
    _permissionNotes: permissionNotes, _autoAddedPermissions: [...autoAddedPermissions],
    network: { cleartext: false },
    webview: {
      backButton: 'history',
      mixedContent: webSettings.mixedContent || 'always_allow',
      hardwareAccelerated: webSettings.hardwareAccelerated !== false,
      domStorage: webSettings.domStorage !== false,
      webgl: webSettings.webgl !== false,
      debugging: webSettings.debugging !== false,
      mediaPlaybackRequiresUserGesture: webSettings.mediaPlaybackRequiresUserGesture === true
    }
  };
}

app.post('/api/keystore/create', async (req, res) => {
  const password = String(req.body.password || '');
  if (password.length < 8) return res.status(400).json({ message: 'Use at least 8 characters for the release-key password.' });
  const tempKey = path.join(os.tmpdir(), `forge-${nanoid(14)}.keystore`);
  try {
    const env = { ...process.env, FORGE_KEY_PASSWORD: password };
    await execFileAsync('keytool', ['-genkeypair','-v','-keystore',tempKey,'-storetype','JKS','-alias',releaseAlias,'-keyalg','RSA','-keysize','2048','-validity','10000','-dname','CN=Forge Studio Release,O=Forge Studio,C=TT','-storepass:env','FORGE_KEY_PASSWORD','-keypass:env','FORGE_KEY_PASSWORD','-noprompt'], { timeout: 30000, windowsHide: true, env });
    res.download(tempKey, 'forge-release.keystore', () => { try { fs.unlinkSync(tempKey); } catch (_) {} });
  } catch (error) {
    try { fs.unlinkSync(tempKey); } catch (_) {}
    res.status(500).json({ message: error.message || 'keytool could not create the release key. Ensure a full JDK is installed.' });
  }
});

app.post('/api/jobs', upload.array('files'), async (req, res) => {
  const id = nanoid(10);
  let config;
  try { config = buildConfig(req); if (!/^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/.test(config.packageId)) throw new Error('Invalid Android package identifier.'); } catch (error) { cleanUploads(req.files); return res.status(400).json({ message: error.message }); }
  const sourceMode = String(req.body.sourceMode || 'files');
  if (!['files','live_url','zip_url'].includes(sourceMode)) { cleanUploads(req.files); return res.status(400).json({ message: 'Choose uploaded files, a live website URL, or a project ZIP URL.' }); }
  let sourceUrl = null;
  try {
    if (sourceMode === 'live_url') sourceUrl = parseHttpsUrl(req.body.liveUrl, 'Website URL');
    if (sourceMode === 'zip_url') sourceUrl = parseHttpsUrl(req.body.zipUrl, 'Project ZIP URL');
  } catch (error) {
    cleanUploads(req.files);
    return res.status(400).json({ message: error.message });
  }
  const target = req.body.target === 'aab' ? 'aab' : (req.body.target === 'pwa' ? 'pwa' : 'apk');
  const release = req.body.release === 'true' || target === 'aab';
  const password = String(req.body.keystorePassword || '');
  const incomingFiles = req.files || [];
  const uploadedKey = incomingFiles.find(f => f.originalname === 'nitron-release.keystore');
  if (release && (!uploadedKey || password.length < 8)) { cleanUploads(incomingFiles); return res.status(400).json({ message: 'Select your release keystore and enter its password before making a signed release build.' }); }
  if (release) {
    const env = { ...process.env, FORGE_KEY_PASSWORD: password };
    try {
      await execFileAsync('keytool', ['-list','-keystore',uploadedKey.path,'-alias',releaseAlias,'-storepass:env','FORGE_KEY_PASSWORD'], { timeout: 15000, windowsHide: true, env });
    } catch (_) {
      cleanUploads(incomingFiles);
      return res.status(400).json({ message: `The keystore password is incorrect or the key entry alias must be "${releaseAlias}". Generate a new release key or use the existing key pair with this alias.` });
    }
  }
  jobs[id] = { status: 'building', target, logs: [] };
  res.json({ id });

  const workDir = path.join(buildsRoot, id);
  let uploadedFiles = incomingFiles;
  try {
    fs.mkdirSync(workDir, { recursive: true });
    if (sourceMode === 'zip_url') {
      const downloadedZip = await downloadPublicZip(sourceUrl.href, path.join(uploadDir, `project-${id}.zip`));
      uploadedFiles = [...incomingFiles, downloadedZip];
      sendLog(id, `Project ZIP downloaded (${formatBytes(downloadedZip.size)}).`);
    }
    if (sourceMode === 'live_url') {
      const extraHosts = String(req.body.allowedHosts || '')
        .split(/[\s,]+/)
        .map(h => h.trim().toLowerCase())
        .filter(h => /^[a-z0-9.-]+$/.test(h));
      const allowedHostSet = new Set([sourceUrl.hostname.toLowerCase(), ...extraHosts]);
      config.webview = {
        ...config.webview,
        startUrl: sourceUrl.href,
        externalLinks: 'inapp',
        allowedHosts: [...allowedHostSet]
      };
      config.splashScreen = {
        ...config.splashScreen,
        backgroundColor: (config.splashScreen && config.splashScreen.backgroundColor) || '#0b0d14'
      };
      const redirectUrl = JSON.stringify(sourceUrl.href).replace(/</g, '\\u003c');
      const escapedHref = sourceUrl.href.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      const escapedTitle = config.name.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      const escapedHost = sourceUrl.hostname.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      const wrapperBg = (config.splashScreen && config.splashScreen.backgroundColor) || '#0b0d14';
      const wrapper = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="color-scheme" content="dark"><title>${escapedTitle}</title><style>html,body{height:100%;background:${wrapperBg}}body{margin:0;display:flex;align-items:center;justify-content:center;color:#f4f6fb;font:16px/1.5 system-ui,-apple-system,'Segoe UI',Roboto,sans-serif}.card{width:min(420px,calc(100% - 48px));text-align:center}.spin{width:34px;height:34px;margin:0 auto 18px;border-radius:50%;border:3px solid rgba(155,140,255,.25);border-top-color:#9b8cff;animation:forge-spin .8s linear infinite}@keyframes forge-spin{to{transform:rotate(360deg)}}h1{margin:0 0 6px;font-size:19px;font-weight:700}p{margin:0;color:#8791a6;font-size:14px;word-break:break-all}#forge-slow{display:none;margin-top:16px;font-size:13px}.btn{display:inline-block;margin-top:20px;padding:11px 20px;border:0;border-radius:12px;background:#9b8cff;color:#171029;font-weight:650;font-size:14px;cursor:pointer;text-decoration:none}</style></head><body><div class="card"><div class="spin"></div><h1>${escapedTitle}</h1><p>Connecting to ${escapedHost}</p><p id="forge-slow">Waking up server — free Render instances can take 20–40 seconds.</p><button class="btn" type="button" id="forge-retry">Load App</button></div><script>(function(){var target=${redirectUrl};var go=function(){try{window.location.replace(target);}catch(e){window.location.href=target;}};document.getElementById('forge-retry').addEventListener('click',go);setTimeout(function(){var e=document.getElementById('forge-slow');if(e)e.style.display='block';try{fetch(target,{mode:'no-cors',cache:'no-store'}).then(go,function(){});}catch(err){}},4000);go();})();</script></body></html>`;
      fs.writeFileSync(path.join(workDir, 'index.html'), wrapper);
      sendLog(id, `Live website mode: ${sourceUrl.hostname} configured for direct native WebView load (startUrl + externalLinks=inapp + allowedHosts=[${[...allowedHostSet].join(', ')}]).`);
      sendLog(id, 'Requires the runtime meta-data patch (scripts/patch-nitron-runtime-config.js); the Docker build verifies it is in classes.dex.');
    } else {
      reconcileProjectAssets(workDir, uploadedFiles, msg => sendLog(id, msg));
    }

    const iconFile = uploadedFiles.find(f => f.originalname === 'icon.png');
    if (iconFile) {
      if (!iconFile.size || iconFile.size < 16) throw new Error('The uploaded launcher icon is empty or invalid. Re-select the image and try again.');
      fs.copyFileSync(iconFile.path, path.join(workDir, 'icon.png'));
    }
    const packagedIcon = path.join(workDir, 'icon.png');
    if (fs.existsSync(packagedIcon) && fs.statSync(packagedIcon).size >= 16) {
      config.icon = './icon.png';
      sendLog(id, `Launcher icon: custom PNG received (${fs.statSync(packagedIcon).size} bytes).`);
    } else {
      delete config.icon;
      sendLog(id, 'Launcher icon: no custom icon received; Nitron will use its default icon.');
    }
    if (!fs.existsSync(path.join(workDir, 'index.html'))) throw new Error('No index.html found. Ensure the project files or ZIP contain index.html at the project root.');

    const pluginDir = path.join(workDir, 'plugins');
    fs.mkdirSync(pluginDir, { recursive: true });
    const permissionPlugin = `package com.forge.permission;

import android.app.AlarmManager;
import android.app.AppOpsManager;
import android.app.NotificationManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.PermissionInfo;
import android.content.res.Configuration;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.PowerManager;
import android.os.Process;
import android.provider.Settings;
import com.nicron.webview.NitronMethod;
import com.nicron.webview.NitronPlugin;
import com.nicron.webview.PluginCall;
import org.json.JSONArray;
import org.json.JSONObject;
import java.util.ArrayList;
import java.util.List;

public class PermissionPlugin extends NitronPlugin {
    private final java.util.Map<Integer, PluginCall> pendingCalls = new java.util.HashMap<>();
    private final java.util.Map<Integer, JSONArray> accumulatedGranted = new java.util.HashMap<>();
    private final java.util.Map<Integer, JSONArray> accumulatedDenied = new java.util.HashMap<>();
    private static final int STARTUP_REQUEST_CODE = 73;
    private static final int MICROPHONE_REQUEST_CODE = 74;
    private static final int BACKGROUND_LOCATION_REQUEST_CODE = 75;
    private static final int SINGLE_REQUEST_CODE = 76;

    private String packageName() { return getContext().getPackageName(); }

    @NitronMethod
    public void getSystemTheme(PluginCall call) throws Exception {
        int mode = getContext().getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK;
        boolean dark = mode == Configuration.UI_MODE_NIGHT_YES;
        JSONObject result = new JSONObject();
        result.put("theme", dark ? "dark" : "light");
        result.put("isDark", dark);
        result.put("uiMode", mode);
        result.put("source", "android-configuration");
        call.resolve(result);
    }
    private boolean isAutoAdded(String permission) { return __AUTO_ADDED_PERMISSION_LIST__.contains(permission); }
    private boolean declared(String permission) {
        try {
            PackageInfo info = getContext().getPackageManager().getPackageInfo(packageName(), PackageManager.GET_PERMISSIONS);
            if (info.requestedPermissions == null) return false;
            for (String item : info.requestedPermissions) if (permission.equals(item)) return true;
        } catch (Exception ignored) {}
        return false;
    }

    private boolean isRuntimePermission(String p) {
        if (Build.VERSION.SDK_INT < 23) return false;
        try {
            PermissionInfo info = getContext().getPackageManager().getPermissionInfo(p, 0);
            if ((info.protectionLevel & PermissionInfo.PROTECTION_DANGEROUS) != 0) return true;
        } catch (Exception ignored) {}
        return isKnownRuntimePermission(p);
    }

    private boolean isKnownRuntimePermission(String p) {
        return p.equals("android.permission.CAMERA") || p.equals("android.permission.RECORD_AUDIO")
            || p.equals("android.permission.ACCESS_FINE_LOCATION") || p.equals("android.permission.ACCESS_COARSE_LOCATION")
            || p.equals("android.permission.ACCESS_BACKGROUND_LOCATION")
            || p.equals("android.permission.READ_CONTACTS") || p.equals("android.permission.WRITE_CONTACTS")
            || p.equals("android.permission.GET_ACCOUNTS") || p.equals("android.permission.READ_CALENDAR")
            || p.equals("android.permission.WRITE_CALENDAR") || p.equals("android.permission.READ_PHONE_STATE")
            || p.equals("android.permission.CALL_PHONE") || p.equals("android.permission.ANSWER_PHONE_CALLS")
            || p.equals("android.permission.READ_PHONE_NUMBERS") || p.equals("android.permission.SEND_SMS")
            || p.equals("android.permission.RECEIVE_SMS") || p.equals("android.permission.READ_SMS")
            || p.equals("android.permission.RECEIVE_MMS") || p.equals("android.permission.ACTIVITY_RECOGNITION")
            || p.equals("android.permission.BODY_SENSORS") || p.equals("android.permission.BODY_SENSORS_BACKGROUND")
            || p.equals("android.permission.POST_NOTIFICATIONS") || p.equals("android.permission.READ_MEDIA_IMAGES")
            || p.equals("android.permission.READ_MEDIA_VIDEO") || p.equals("android.permission.READ_MEDIA_AUDIO")
            || p.equals("android.permission.READ_MEDIA_VISUAL_USER_SELECTED") || p.equals("android.permission.READ_EXTERNAL_STORAGE")
            || p.equals("android.permission.WRITE_EXTERNAL_STORAGE") || p.equals("android.permission.ACCESS_MEDIA_LOCATION")
            || p.equals("android.permission.BLUETOOTH_SCAN") || p.equals("android.permission.BLUETOOTH_CONNECT")
            || p.equals("android.permission.BLUETOOTH_ADVERTISE") || p.equals("android.permission.NEARBY_WIFI_DEVICES")
            || p.equals("android.permission.UWB_RANGING") || p.equals("android.permission.READ_CALL_LOG")
            || p.equals("android.permission.WRITE_CALL_LOG") || p.equals("android.permission.PROCESS_OUTGOING_CALLS");
    }

    private boolean applicable(String p) {
        int sdk = Build.VERSION.SDK_INT;
        if (p.equals("android.permission.ACCESS_FINE_LOCATION") && isAutoAdded(p)) {
            boolean bluetoothNeedsLocation = declared("android.permission.BLUETOOTH_SCAN") && sdk < 31;
            boolean wifiNeedsLocation = declared("android.permission.NEARBY_WIFI_DEVICES") && sdk < 33;
            if (!bluetoothNeedsLocation && !wifiNeedsLocation) return false;
        }
        if (p.endsWith("POST_NOTIFICATIONS")) return sdk >= 33;
        if (p.endsWith("READ_MEDIA_IMAGES") || p.endsWith("READ_MEDIA_VIDEO") || p.endsWith("READ_MEDIA_AUDIO")) return sdk >= 33;
        if (p.endsWith("READ_MEDIA_VISUAL_USER_SELECTED")) return sdk >= 34;
        if (p.endsWith("BLUETOOTH_SCAN") || p.endsWith("BLUETOOTH_CONNECT") || p.endsWith("BLUETOOTH_ADVERTISE")) return sdk >= 31;
        if (p.endsWith("NEARBY_WIFI_DEVICES")) return sdk >= 33;
        if (p.endsWith("ACTIVITY_RECOGNITION")) return sdk >= 29;
        if (p.endsWith("ACCESS_BACKGROUND_LOCATION")) return sdk >= 29;
        if (p.endsWith("ACCESS_MEDIA_LOCATION")) return sdk >= 29;
        if (p.endsWith("READ_PHONE_NUMBERS") || p.endsWith("ANSWER_PHONE_CALLS")) return sdk >= 26;
        if (p.endsWith("READ_EXTERNAL_STORAGE")) return sdk <= 32;
        if (p.endsWith("WRITE_EXTERNAL_STORAGE")) return sdk <= 28;
        if (p.endsWith("BODY_SENSORS_BACKGROUND")) return sdk >= 33;
        if (p.endsWith("UWB_RANGING")) return sdk >= 31;
        return true;
    }

    private boolean isSpecial(String p) {
        return p.equals("android.permission.SYSTEM_ALERT_WINDOW")
            || p.equals("android.permission.MANAGE_EXTERNAL_STORAGE")
            || p.equals("android.permission.SCHEDULE_EXACT_ALARM")
            || p.equals("android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS")
            || p.equals("android.permission.REQUEST_INSTALL_PACKAGES")
            || p.equals("android.permission.WRITE_SETTINGS")
            || p.equals("android.permission.ACCESS_NOTIFICATION_POLICY")
            || p.equals("android.permission.USE_FULL_SCREEN_INTENT")
            || p.equals("android.permission.PACKAGE_USAGE_STATS")
            || p.equals("android.permission.ACCESS_BACKGROUND_LOCATION") && Build.VERSION.SDK_INT >= 30;
    }

    private boolean isRestricted(String p) {
        return p.equals("android.permission.READ_SMS") || p.equals("android.permission.SEND_SMS")
            || p.equals("android.permission.RECEIVE_SMS") || p.equals("android.permission.RECEIVE_MMS")
            || p.equals("android.permission.READ_CALL_LOG") || p.equals("android.permission.WRITE_CALL_LOG")
            || p.equals("android.permission.PROCESS_OUTGOING_CALLS") || p.equals("android.permission.BODY_SENSORS_BACKGROUND")
            || p.equals("android.permission.USE_EXACT_ALARM");
    }

    private boolean specialGranted(String p) {
        Context c = getContext();
        if (p.equals("android.permission.SYSTEM_ALERT_WINDOW")) return Build.VERSION.SDK_INT < 23 || Settings.canDrawOverlays(c);
        if (p.equals("android.permission.MANAGE_EXTERNAL_STORAGE")) return Build.VERSION.SDK_INT < 30 || Environment.isExternalStorageManager();
        if (p.equals("android.permission.SCHEDULE_EXACT_ALARM")) {
            if (Build.VERSION.SDK_INT < 31) return true;
            AlarmManager am = (AlarmManager)c.getSystemService(Context.ALARM_SERVICE);
            return am != null && am.canScheduleExactAlarms();
        }
        if (p.equals("android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS")) {
            if (Build.VERSION.SDK_INT < 23) return true;
            PowerManager pm = (PowerManager)c.getSystemService(Context.POWER_SERVICE);
            return pm != null && pm.isIgnoringBatteryOptimizations(packageName());
        }
        if (p.equals("android.permission.REQUEST_INSTALL_PACKAGES")) return Build.VERSION.SDK_INT < 26 || c.getPackageManager().canRequestPackageInstalls();
        if (p.equals("android.permission.WRITE_SETTINGS")) return Build.VERSION.SDK_INT < 23 || Settings.System.canWrite(c);
        if (p.equals("android.permission.ACCESS_NOTIFICATION_POLICY")) {
            if (Build.VERSION.SDK_INT < 23) return true;
            NotificationManager nm = (NotificationManager)c.getSystemService(Context.NOTIFICATION_SERVICE);
            return nm != null && nm.isNotificationPolicyAccessGranted();
        }
        if (p.equals("android.permission.USE_FULL_SCREEN_INTENT")) {
            if (Build.VERSION.SDK_INT < 34) return true;
            NotificationManager nm = (NotificationManager)c.getSystemService(Context.NOTIFICATION_SERVICE);
            return nm != null && nm.canUseFullScreenIntent();
        }
        if (p.equals("android.permission.PACKAGE_USAGE_STATS")) {
            AppOpsManager ops = (AppOpsManager)c.getSystemService(Context.APP_OPS_SERVICE);
            if (ops == null) return false;
            try { return ops.checkOpNoThrow(AppOpsManager.OPSTR_GET_USAGE_STATS, Process.myUid(), packageName()) == AppOpsManager.MODE_ALLOWED; }
            catch (Exception ignored) { return false; }
        }
        if (p.equals("android.permission.ACCESS_BACKGROUND_LOCATION") && Build.VERSION.SDK_INT >= 30) return hasPermission(p);
        return hasPermission(p);
    }

    private String settingsAction(String p) {
        if (p.equals("android.permission.SYSTEM_ALERT_WINDOW")) return Settings.ACTION_MANAGE_OVERLAY_PERMISSION;
        if (p.equals("android.permission.MANAGE_EXTERNAL_STORAGE") && Build.VERSION.SDK_INT >= 30) return Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION;
        if (p.equals("android.permission.SCHEDULE_EXACT_ALARM") && Build.VERSION.SDK_INT >= 31) return Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM;
        if (p.equals("android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS") && Build.VERSION.SDK_INT >= 23) return Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS;
        if (p.equals("android.permission.REQUEST_INSTALL_PACKAGES") && Build.VERSION.SDK_INT >= 26) return Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES;
        if (p.equals("android.permission.WRITE_SETTINGS") && Build.VERSION.SDK_INT >= 23) return Settings.ACTION_MANAGE_WRITE_SETTINGS;
        if (p.equals("android.permission.ACCESS_NOTIFICATION_POLICY") && Build.VERSION.SDK_INT >= 23) return Settings.ACTION_NOTIFICATION_POLICY_ACCESS_SETTINGS;
        if (p.equals("android.permission.USE_FULL_SCREEN_INTENT") && Build.VERSION.SDK_INT >= 34) return Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT;
        if (p.equals("android.permission.PACKAGE_USAGE_STATS")) return Settings.ACTION_USAGE_ACCESS_SETTINGS;
        return Settings.ACTION_APPLICATION_DETAILS_SETTINGS;
    }

    private String statusOf(String p) {
        if (!declared(p)) return "not_declared";
        if (!applicable(p)) return "not_applicable";
        if (isSpecial(p)) return specialGranted(p) ? "granted" : "requires_settings";
        if (hasPermission(p)) return "granted";
        if (isRestricted(p)) return "restricted";
        return "denied";
    }

    private List<String> declaredPermissions() throws Exception {
        List<String> result = new ArrayList<>();
        PackageInfo info = getContext().getPackageManager().getPackageInfo(packageName(), PackageManager.GET_PERMISSIONS);
        if (info.requestedPermissions != null) for (String p : info.requestedPermissions) result.add(p);
        return result;
    }

    private void resolveEmpty(PluginCall call, boolean granted) throws Exception {
        JSONObject result = new JSONObject(); result.put("granted", granted); result.put("allGranted", granted);
        result.put("grantedPermissions", new JSONArray()); result.put("deniedPermissions", new JSONArray());
        result.put("requiresSettings", new JSONArray()); call.resolve(result);
    }

    private void beginRequest(PluginCall call, String[] permissions, int requestCode) throws Exception {
        if (permissions.length == 0) { resolveEmpty(call, true); return; }
        synchronized (pendingCalls) {
            if (!pendingCalls.isEmpty()) { call.reject("Another Android permission request is already in progress. Try again in a moment."); return; }
            pendingCalls.put(requestCode, call);
            accumulatedGranted.put(requestCode, new JSONArray());
            accumulatedDenied.put(requestCode, new JSONArray());
        }
        runOnUiThread(() -> requestPermissions(permissions, requestCode));
    }

    private boolean foregroundLocationGranted() {
        return hasPermission("android.permission.ACCESS_FINE_LOCATION") || hasPermission("android.permission.ACCESS_COARSE_LOCATION");
    }

    @NitronMethod
    public void requestStartupPermissions(PluginCall call) throws Exception {
        List<String> missing = new ArrayList<>();
        for (String p : declaredPermissions()) {
            if (!isRuntimePermission(p) || !applicable(p) || isSpecial(p) || isRestricted(p) || p.equals("android.permission.ACCESS_BACKGROUND_LOCATION")) continue;
            if (!hasPermission(p)) missing.add(p);
        }
        if (!declared("android.permission.READ_MEDIA_IMAGES") && !declared("android.permission.READ_MEDIA_VIDEO")) missing.remove("android.permission.READ_MEDIA_VISUAL_USER_SELECTED");
        if (missing.isEmpty() && Build.VERSION.SDK_INT == 29 && declared("android.permission.ACCESS_BACKGROUND_LOCATION")
            && foregroundLocationGranted() && !hasPermission("android.permission.ACCESS_BACKGROUND_LOCATION")) {
            beginRequest(call, new String[]{"android.permission.ACCESS_BACKGROUND_LOCATION"}, BACKGROUND_LOCATION_REQUEST_CODE);
        } else {
            beginRequest(call, missing.toArray(new String[0]), STARTUP_REQUEST_CODE);
        }
    }

    @NitronMethod
    public void requestMicrophonePermission(PluginCall call) throws Exception {
        String p = "android.permission.RECORD_AUDIO";
        if (!declared(p)) { call.reject("Microphone permission was not selected in Forge Studio. Add RECORD_AUDIO and rebuild the APK."); return; }
        if (hasPermission(p)) { JSONObject r = new JSONObject(); r.put("granted", true); r.put("allGranted", true); r.put("permission", p); call.resolve(r); return; }
        beginRequest(call, new String[]{p}, MICROPHONE_REQUEST_CODE);
    }

    @NitronMethod
    public void requestRuntimePermission(PluginCall call) throws Exception {
        String shortName = call.getString("permission", "");
        String p = shortName.startsWith("android.permission.") ? shortName : "android.permission." + shortName;
        if (!declared(p)) { call.reject("This permission is not selected in the Forge Studio build: " + shortName); return; }
        if (isRestricted(p)) { call.reject("Android or app-distribution policy restricts this permission. The app installer or store eligibility may control whether it can be granted."); return; }
        if (!isRuntimePermission(p) || isSpecial(p)) { call.reject("This permission does not use the standard Android runtime dialog. Check its special-access status and use openPermissionSettings()."); return; }
        if (!applicable(p)) { JSONObject r = new JSONObject(); r.put("granted", false); r.put("status", "not_applicable"); r.put("permission", p); call.resolve(r); return; }
        if (p.equals("android.permission.ACCESS_BACKGROUND_LOCATION") && Build.VERSION.SDK_INT >= 30) { call.reject("Android requires background location to be enabled separately in App info settings after foreground location is granted."); return; }
        if (p.equals("android.permission.ACCESS_BACKGROUND_LOCATION") && !foregroundLocationGranted()) { call.reject("Grant approximate or precise location first, then request background location."); return; }
        if (hasPermission(p)) { JSONObject r = new JSONObject(); r.put("granted", true); r.put("status", "granted"); r.put("permission", p); call.resolve(r); return; }
        beginRequest(call, new String[]{p}, SINGLE_REQUEST_CODE);
    }

    @NitronMethod
    public void getPermissionStatuses(PluginCall call) throws Exception {
        JSONObject statuses = new JSONObject(); JSONArray needsSettings = new JSONArray(); JSONArray denied = new JSONArray(); JSONArray restricted = new JSONArray();
        for (String p : declaredPermissions()) {
            if (!p.startsWith("android.permission.")) continue;
            String shortName = p.substring("android.permission.".length());
            String status = statusOf(p); statuses.put(shortName, status);
            if ("requires_settings".equals(status)) needsSettings.put(shortName);
            if ("denied".equals(status)) denied.put(shortName);
            if ("restricted".equals(status)) restricted.put(shortName);
        }
        JSONObject result = new JSONObject(); result.put("statuses", statuses); result.put("requiresSettings", needsSettings);
        result.put("denied", denied); result.put("restricted", restricted); result.put("sdkInt", Build.VERSION.SDK_INT);
        call.resolve(result);
    }

    @NitronMethod
    public void openPermissionSettings(PluginCall call) throws Exception {
        String shortName = call.getString("permission", "");
        String p = shortName.startsWith("android.permission.") ? shortName : "android.permission." + shortName;
        if (!declared(p)) { call.reject("This permission was not selected in the Forge Studio build."); return; }
        if (!isSpecial(p)) { call.reject("This permission does not require a special Settings screen."); return; }
        String action = settingsAction(p);
        Intent intent = new Intent(action);
        if (!p.equals("android.permission.ACCESS_NOTIFICATION_POLICY") && !p.equals("android.permission.PACKAGE_USAGE_STATS")) {
            intent.setData(Uri.parse("package:" + packageName()));
        }
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try { getContext().startActivity(intent); }
        catch (Exception first) {
            Intent fallback = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + packageName()));
            fallback.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK); getContext().startActivity(fallback);
        }
        JSONObject result = new JSONObject(); result.put("opened", true); result.put("permission", shortName); result.put("action", action); call.resolve(result);
    }

    @NitronMethod
    public void openAppSettings(PluginCall call) throws Exception {
        Intent intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + packageName()));
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        getContext().startActivity(intent);
        JSONObject result = new JSONObject(); result.put("opened", true); call.resolve(result);
    }

    @Override
    protected void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        if (requestCode != STARTUP_REQUEST_CODE && requestCode != MICROPHONE_REQUEST_CODE && requestCode != BACKGROUND_LOCATION_REQUEST_CODE && requestCode != SINGLE_REQUEST_CODE) return;
        PluginCall call;
        synchronized (pendingCalls) { call = pendingCalls.get(requestCode); }
        if (call == null) return;
        try {
            JSONArray granted = accumulatedGranted.get(requestCode); JSONArray denied = accumulatedDenied.get(requestCode);
            if (granted == null) granted = new JSONArray(); if (denied == null) denied = new JSONArray();
            for (int i = 0; i < permissions.length; i++) {
                boolean ok = i < grantResults.length && grantResults[i] == PackageManager.PERMISSION_GRANTED;
                if (ok) granted.put(permissions[i]); else denied.put(permissions[i]);
            }
            if (requestCode == STARTUP_REQUEST_CODE && Build.VERSION.SDK_INT == 29
                && declared("android.permission.ACCESS_BACKGROUND_LOCATION") && foregroundLocationGranted()
                && !hasPermission("android.permission.ACCESS_BACKGROUND_LOCATION")) {
                synchronized (pendingCalls) {
                    pendingCalls.remove(STARTUP_REQUEST_CODE); pendingCalls.put(BACKGROUND_LOCATION_REQUEST_CODE, call);
                    accumulatedGranted.remove(STARTUP_REQUEST_CODE); accumulatedDenied.remove(STARTUP_REQUEST_CODE);
                    accumulatedGranted.put(BACKGROUND_LOCATION_REQUEST_CODE, granted); accumulatedDenied.put(BACKGROUND_LOCATION_REQUEST_CODE, denied);
                }
                runOnUiThread(() -> requestPermissions(new String[]{"android.permission.ACCESS_BACKGROUND_LOCATION"}, BACKGROUND_LOCATION_REQUEST_CODE));
                return;
            }
            JSONArray needsSettings = new JSONArray();
            if (declared("android.permission.ACCESS_BACKGROUND_LOCATION") && Build.VERSION.SDK_INT >= 30 && foregroundLocationGranted() && !hasPermission("android.permission.ACCESS_BACKGROUND_LOCATION")) needsSettings.put("ACCESS_BACKGROUND_LOCATION");
            JSONObject result = new JSONObject(); result.put("grantedPermissions", granted); result.put("deniedPermissions", denied);
            result.put("allGranted", denied.length() == 0 && needsSettings.length() == 0); result.put("requiresSettings", needsSettings);
            if (requestCode == MICROPHONE_REQUEST_CODE) { result.put("granted", hasPermission("android.permission.RECORD_AUDIO")); result.put("permission", "android.permission.RECORD_AUDIO"); }
            if (requestCode == SINGLE_REQUEST_CODE) { result.put("granted", permissions.length > 0 && grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED); result.put("permission", permissions.length > 0 ? permissions[0] : ""); }
            synchronized (pendingCalls) { pendingCalls.remove(requestCode); accumulatedGranted.remove(requestCode); accumulatedDenied.remove(requestCode); }
            call.resolve(result);
        } catch (Exception e) {
            synchronized (pendingCalls) { pendingCalls.remove(requestCode); accumulatedGranted.remove(requestCode); accumulatedDenied.remove(requestCode); }
            call.reject(e.getMessage());
        }
    }

}`;
    const autoAddedPermissions = config._autoAddedPermissions || [];
    const autoAddedJava = `java.util.Arrays.asList(${autoAddedPermissions.map(p => JSON.stringify('android.permission.' + p)).join(',')})`;
    fs.writeFileSync(path.join(pluginDir, 'PermissionPlugin.java'), permissionPlugin.replace('__AUTO_ADDED_PERMISSION_LIST__', autoAddedJava));
    fs.writeFileSync(path.join(pluginDir, 'TtsPlugin.java'), FORGE_TTS_PLUGIN_JAVA);
    config.plugins = [...(config.plugins || []), './plugins/PermissionPlugin.java', './plugins/TtsPlugin.java'];
    config.onPluginError = 'error';
    sendLog(id, 'Native plugin source registered: ./plugins/PermissionPlugin.java (onPluginError=error).');
    sendLog(id, `Plugin config: ${JSON.stringify(config.plugins)}`);

    const appEntry = path.join(workDir, 'index.html');
    let appHtml = fs.readFileSync(appEntry, 'utf8');
    const mediaThemeExpression = "value==='system'?(matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'):value";
    const nativeThemeExpression = "value==='system'?((window.ForgeAndroidTheme&&window.ForgeAndroidTheme.current)|| (matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light')):value";
    if (appHtml.includes(mediaThemeExpression)) appHtml = appHtml.replace(mediaThemeExpression, nativeThemeExpression);
    const startupPermissionScript = `<script id="forge-android-webview-mic-shim">(function(){
      var forgeShowSystemBars = ${config.statusBar ? 'true' : 'false'};
      function bridge(){return (window.Nitron&&window.Nitron.plugins)?window.Nitron:((window.NitronRuntime&&window.NitronRuntime.plugins)?window.NitronRuntime:window.Nitron);}
      function applySystemBars(){
        var b=bridge();
        if(!b||typeof b.setSystemBarsVisible!=='function'){
          var missing=new Error('Native system-bar control is unavailable. Rebuild using the updated Forge Studio image.');
          console.warn('[Forge] Could not apply Android system-bar setting:',missing.message);
          try{window.dispatchEvent(new CustomEvent('forge:system-bars-error',{detail:{message:missing.message}}));}catch(e){}
          return Promise.resolve(null);
        }
        try{b.setSystemBarsVisible(forgeShowSystemBars);return Promise.resolve({visible:forgeShowSystemBars});}
        catch(error){console.warn('[Forge] Could not apply Android system-bar setting:',error&&error.message||error);try{window.dispatchEvent(new CustomEvent('forge:system-bars-error',{detail:{message:error&&error.message||String(error)}}));}catch(e){}return Promise.resolve(null);}
      }
      window.ForgeApplySystemBars=applySystemBars;
      function permApi(){var b=bridge();return b&&b.plugins&&b.plugins.Permission;}
      var origGUM=null;
      if(navigator.mediaDevices&&typeof navigator.mediaDevices.getUserMedia==='function'){
        origGUM=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
        navigator.mediaDevices.getUserMedia=function(constraints){
          var wantsAudio=!!(constraints&&constraints.audio);
          if(!wantsAudio)return origGUM(constraints);
          var p=permApi();
          if(!p||typeof p.requestMicrophonePermission!=='function'){
            return origGUM(constraints);
          }
          return p.requestMicrophonePermission().then(function(result){
            if(result&&result.granted===false){
              var err=new Error('Microphone permission was denied.');err.name='NotAllowedError';throw err;
            }
            return origGUM(constraints);
          },function(err){
            console.warn('[Forge] native mic request failed, falling back:',err);
            return origGUM(constraints);
          });
        };
      }
    })();</script><script id="forge-android-permission-startup">(function(){
      var permissionNames={SYSTEM_ALERT_WINDOW:'Display over other apps',MANAGE_EXTERNAL_STORAGE:'Manage all files',SCHEDULE_EXACT_ALARM:'Exact alarms',USE_EXACT_ALARM:'Exact alarms',REQUEST_IGNORE_BATTERY_OPTIMIZATIONS:'Battery optimization exemption',REQUEST_INSTALL_PACKAGES:'Install unknown apps',WRITE_SETTINGS:'Modify system settings',ACCESS_NOTIFICATION_POLICY:'Do Not Disturb access',PACKAGE_USAGE_STATS:'Usage access',ACCESS_BACKGROUND_LOCATION:'Background location'};
      function bridge(){return (window.Nitron&&window.Nitron.plugins)?window.Nitron:((window.NitronRuntime&&window.NitronRuntime.plugins)?window.NitronRuntime:window.Nitron);}
      function applySystemBars(){return typeof window.ForgeApplySystemBars==='function'?window.ForgeApplySystemBars():Promise.resolve(null);}
      function api(){var b=bridge();return b&&b.plugins&&b.plugins.Permission;}
      function dispatch(name,detail){try{window.dispatchEvent(new CustomEvent(name,{detail:detail}));}catch(e){}}
      function showSettingsHelp(items,denied,restricted){
        items=items||[];denied=denied||[];restricted=restricted||[];
        var oldPanel=document.getElementById('forge-permission-help');if(oldPanel)oldPanel.remove();
        if(!items.length&&!denied.length&&!restricted.length)return;
        var panel=document.createElement('div');panel.id='forge-permission-help';
        panel.style.cssText='position:fixed;z-index:2147483647;inset:auto 14px 14px 14px;max-width:560px;margin:0 auto;padding:18px;border-radius:18px;background:#171923;color:#fff;box-shadow:0 12px 48px #0008;font:14px/1.45 system-ui,sans-serif;max-height:70vh;overflow:auto';
        var heading=document.createElement('div');heading.textContent='Permission setup';heading.style.cssText='font-weight:700;font-size:17px;margin-bottom:6px';panel.appendChild(heading);
        var intro=document.createElement('p');intro.textContent='Some access is controlled separately by Android. Review only the permissions your app genuinely needs.';intro.style.cssText='margin:0 0 12px;color:#c7cad5';panel.appendChild(intro);
        function addRow(item,kind){var row=document.createElement('div');row.style.cssText='display:flex;align-items:center;justify-content:space-between;gap:12px;padding:9px 0;border-top:1px solid #ffffff22';var label=document.createElement('span');label.textContent=(permissionNames[item]||item.replace(/_/g,' ').toLowerCase())+(kind==='restricted'?' · restricted by Android/policy':'');row.appendChild(label);if(kind==='settings'||kind==='denied'){var btn=document.createElement('button');btn.type='button';btn.textContent=kind==='settings'?'Open settings':'App settings';btn.style.cssText='border:0;border-radius:10px;padding:9px 12px;background:#d8c5ff;color:#211936;font-weight:650';btn.addEventListener('click',function(){var p=api();if(!p)return;var task=kind==='settings'&&p.openPermissionSettings?p.openPermissionSettings({permission:item}):(p.openAppSettings?p.openAppSettings():Promise.reject(new Error('App settings action unavailable')));task.then(function(){dispatch('forge:permission-settings-opened',{permission:item});}).catch(function(e){dispatch('forge:permissions-error',{message:e.message});});});row.appendChild(btn);}panel.appendChild(row);}
        items.forEach(function(item){addRow(item,'settings');});denied.forEach(function(item){addRow(item,'denied');});restricted.forEach(function(item){addRow(item,'restricted');});
        var close=document.createElement('button');close.type='button';close.textContent='Not now';close.style.cssText='margin-top:12px;border:1px solid #ffffff55;border-radius:10px;padding:9px 14px;background:transparent;color:#fff';close.addEventListener('click',function(){panel.remove();});panel.appendChild(close);document.body.appendChild(panel);
      }
      function refresh(){var p=api();if(!p||!p.getPermissionStatuses)return Promise.resolve(null);return p.getPermissionStatuses().then(function(result){dispatch('forge:permissions-status',result);if(result)showSettingsHelp(result.requiresSettings,result.denied,result.restricted);return result;}).catch(function(error){dispatch('forge:permissions-error',{message:error&&error.message||String(error)});return null;});}
      function refreshSystemTheme(){var p=api();if(!p||!p.getSystemTheme)return Promise.resolve(null);return p.getSystemTheme().then(function(result){
        var theme=result&&result.theme==='dark'?'dark':'light';
        window.ForgeAndroidTheme=window.ForgeAndroidTheme||{};window.ForgeAndroidTheme.current=theme;window.ForgeAndroidTheme.source='android';
        dispatch('forge:system-theme',{theme:theme,isDark:theme==='dark'});
        try{if(localStorage.getItem('Written Magic.theme')==='system'&&typeof window.applyTheme==='function')window.applyTheme('system');}catch(e){}
        return result;
      }).catch(function(error){dispatch('forge:system-theme-error',{message:error&&error.message||String(error)});return null;});}
      function start(){var p=api();if(!p||!p.requestStartupPermissions){if(window.Nitron||window.NitronRuntime){var message='Forge native Permission plugin is missing. Rebuild this APK using the updated Forge Studio server.';console.warn('[Forge]',message);dispatch('forge:permissions-error',{message:message});dispatch('forge:permissions-manual-required',{permissions:['RECORD_AUDIO','CAMERA'],message:'Microphone and camera access must be enabled manually in Android Settings. Open Settings → Apps → this app → Permissions.'});}return;} p.requestStartupPermissions().then(function(result){dispatch('forge:permissions-result',result);return refresh();}).catch(function(error){console.warn('[Forge] Android permission request failed:',error&&error.message||error);dispatch('forge:permissions-error',{message:error&&error.message||String(error)});refresh();});}
      function boot(){applySystemBars();start();refreshSystemTheme();}
      if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',boot,{once:true});else boot();
      document.addEventListener('visibilitychange',function(){if(!document.hidden){applySystemBars();refresh();refreshSystemTheme();}});
      window.addEventListener('focus',function(){applySystemBars();refresh();refreshSystemTheme();});
      window.addEventListener('pageshow',applySystemBars);
      window.ForgeAndroidPermissions={refresh:refresh,request:function(permission){var p=api();if(!p)return Promise.reject(new Error('Forge Android permission bridge is unavailable'));return p.requestRuntimePermission({permission:permission});},openSettings:function(permission){var p=api();if(!p)return Promise.reject(new Error('Forge Android permission bridge is unavailable'));return p.openPermissionSettings({permission:permission});}};
    })();</script>`;

    {
      const injected = injectTtsShim(appHtml);
      appHtml = injectFileMediaShim(injected.html);
      fs.writeFileSync(appEntry, appHtml);
      if (!injected.beforeAppScripts) {
        sendLog(id, 'WARNING: the TTS shim could not be placed ahead of every app script; relying on the in-place speechSynthesis hijack.');
      }
      sendLog(id, `Native TTS bridge injected (shim v3 @ ${injected.anchor}, first script: ${injected.beforeAppScripts ? 'yes' : 'no'}): narrator uses Android TextToSpeech with word-boundary glow.`);
      sendLog(id, 'Android WebView file-input & media shim injected: detached <input type="file"> anchors safely and content:// audio files materialize into memory.');
    }
    if (!appHtml.includes('forge-android-permission-startup')) {
      const bodyCloseIndex = appHtml.toLowerCase().lastIndexOf('</body>');
      if (bodyCloseIndex >= 0) {
        appHtml = appHtml.slice(0, bodyCloseIndex) + startupPermissionScript + appHtml.slice(bodyCloseIndex);
      } else {
        appHtml += startupPermissionScript;
      }
      fs.writeFileSync(appEntry, appHtml);
    }

    const permissionNotes = config._permissionNotes || [];
    delete config._permissionNotes;
    delete config._autoAddedPermissions;
    permissionNotes.forEach(note => sendLog(id, note));
    fs.writeFileSync(path.join(workDir, 'nitron.config.json'), JSON.stringify(config, null, 2));

    if (target === 'pwa') {
      sendLog(id, 'Packaging Cross-Platform Progressive Web App (manifest.json + sw.js)…');
      const pwaManifest = {
        name: config.name,
        short_name: config.name.slice(0, 16),
        start_url: './index.html',
        display: 'standalone',
        background_color: (config.splashScreen && config.splashScreen.backgroundColor) || '#090b10',
        theme_color: (config.splashScreen && config.splashScreen.backgroundColor) || '#090b10',
        orientation: config.orientation === 'auto' ? 'any' : config.orientation,
        icons: fs.existsSync(path.join(workDir, 'icon.png'))
          ? [{ src: './icon.png', sizes: '1024x1024', type: 'image/png', purpose: 'any maskable' }]
          : []
      };
      fs.writeFileSync(path.join(workDir, 'manifest.json'), JSON.stringify(pwaManifest, null, 2));
      const swCode = `const CACHE_NAME = 'forge-pwa-${config.packageId}-v${config.version}';
const CORE_ASSETS = ['./', './index.html', './manifest.json'];
self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE_NAME).then(c => c.addAll(CORE_ASSETS)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  e.respondWith(caches.match(e.request).then(cached => cached || fetch(e.request).then(res => {
    if (res && res.status === 200 && res.type === 'basic') {
      const copy = res.clone();
      caches.open(CACHE_NAME).then(c => c.put(e.request, copy));
    }
    return res;
  }).catch(() => caches.match('./index.html'))));
});`;
      fs.writeFileSync(path.join(workDir, 'sw.js'), swCode);
      const pwaTags = `<link rel="manifest" href="./manifest.json"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-status-bar-style" content="black-translucent"><meta name="theme-color" content="${pwaManifest.theme_color}"><script>if('serviceWorker'in navigator){window.addEventListener('load',()=>navigator.serviceWorker.register('./sw.js').catch(()=>{}));}</script>`;
      let pwaHtml = fs.readFileSync(appEntry, 'utf8');
      if (!pwaHtml.includes('rel="manifest"')) {
        pwaHtml = pwaHtml.includes('</head>') ? pwaHtml.replace('</head>', pwaTags + '</head>') : pwaTags + pwaHtml;
        fs.writeFileSync(appEntry, pwaHtml);
      }
      fs.mkdirSync(path.join(workDir, 'dist'), { recursive: true });
      const pwaZip = new AdmZip();
      for (const f of walkDirectory(workDir)) {
        if (f.startsWith('dist/') || f.startsWith('plugins/') || f === 'nitron.config.json') continue;
        pwaZip.addLocalFile(path.join(workDir, f), path.posix.dirname(f) === '.' ? '' : path.posix.dirname(f));
      }
      pwaZip.writeZip(path.join(workDir, 'dist', 'app.zip'));
      cleanUploads(uploadedFiles);
      jobs[id] = { status: 'done', target: 'zip', downloadUrl: `/api/jobs/${id}/artifact`, fileName: 'app.zip' };
      sendLog(id, '✓ Cross-Platform PWA bundle (manifest.json + sw.js) packaged successfully.');
      sendLog(id, 'BUILD_COMPLETE');
      if (logStreams[id] && !logStreams[id].writableEnded) logStreams[id].end();
      delete logStreams[id];
      return;
    }

    const args = ['build'];
    if (target === 'aab') args.push('--target', 'aab');
    if (release) {
      fs.copyFileSync(uploadedKey.path, path.join(workDir, 'nitron-release.keystore'));
      args.push('--release');
    }
    sendLog(id, `Starting ${target.toUpperCase()} build…`);
    sendLog(id, `Permissions declared: ${config.permissions.length} (runtime prompts handled by native Permission plugin).`);
    sendLog(id, `Android system bars: ${config.statusBar ? 'shown' : 'hidden with immersive-sticky mode'}.`);
    sendLog(id, 'Plugin packaging is mandatory: build will be rejected unless Nitron embeds the plugin DEX and assets/nitron-plugins.json.');
    const env = { ...process.env };
    if (release) env.NITRON_KEYSTORE_PASSWORD = password;
    const child = require('child_process').spawn('nitron', args, { cwd: workDir, env, windowsHide: true });
    const stdoutState = { pending: '' };
    const stderrState = { pending: '' };
    child.stdout.on('data', data => relayBuildOutput(id, stdoutState, data));
    child.stderr.on('data', data => relayBuildOutput(id, stderrState, data));
    child.on('error', error => {
      flushBuildOutput(id, stdoutState);
      flushBuildOutput(id, stderrState);
      finish(error);
    });
    child.on('close', code => {
      flushBuildOutput(id, stdoutState);
      flushBuildOutput(id, stderrState);
      finish(code === 0 ? null : new Error(`Build failed with exit code ${code}`));
    });
    let finished = false;
    function finish(error) {
      if (finished) return; finished = true;
      cleanUploads(uploadedFiles);
      try { fs.unlinkSync(path.join(workDir, 'nitron-release.keystore')); } catch (_) {}
      const extension = target === 'aab' ? 'aab' : 'apk';
      const artifact = path.join(workDir, 'dist', `app.${extension}`);
      if (!error && fs.existsSync(artifact)) {
        try {
          const archive = new AdmZip(artifact);
          const names = archive.getEntries().map(entry => entry.entryName.replace(/^\//, ''));
          const hasPluginRegistry = names.some(n => n === 'assets/nitron-plugins.json' || n === 'base/assets/nitron-plugins.json');
          const dexPattern = target === 'aab' ? /^base\/dex\/classes(?:[2-9]|[1-9][0-9]+)\.dex$/ : /^classes(?:[2-9]|[1-9][0-9]+)\.dex$/;
          const dexEntry = names.find(name => dexPattern.test(name)) || (hasPluginRegistry ? names.find(n => n.endsWith('classes.dex')) : null);
          const pluginManifest = names.find(name => target === 'aab' ? name === 'base/assets/nitron-plugins.json' : name === 'assets/nitron-plugins.json');
          if (dexEntry && pluginManifest) {
            const manifestEntry = archive.getEntry(pluginManifest);
            const manifestText = manifestEntry ? manifestEntry.getData().toString('utf8') : '';
            if (manifestText.includes('Permission')) {
              sendLog(id, `✓ Native plugin verified in artifact: ${dexEntry} + ${pluginManifest}.`);
            } else {
              throw new Error('The plugin registry does not list PermissionPlugin.');
            }
          } else {
            throw new Error(`Native permission plugin is missing (DEX=${dexEntry || 'missing'}, registry=${pluginManifest || 'missing'}). Use the plugin-enabled Nitron build; this APK cannot show runtime permission prompts.`);
          }
          const htmlName = names.find(n => /^(base\/)?assets\/www\/index\.html$/.test(n));
          if (!htmlName) {
            sendLog(id, 'WARNING: no assets/www/index.html in the artifact; skipped narrator shim verification.');
          } else {
            const packedHtml = archive.getEntry(htmlName).getData().toString('utf8');
            const firstScriptAt = packedHtml.search(/<script\b/i);
            const shimAt = packedHtml.search(/<script id="forge-android-tts-shim">/i);
            if (shimAt < 0) throw new Error('the packaged index.html has no Forge TTS shim, so the narrator would be silent');
            if (shimAt !== firstScriptAt) throw new Error("the Forge TTS shim is not the first script in the packaged index.html, so app code would capture WebView's dead speechSynthesis and the narrator would be silent");
            sendLog(id, 'Narrator verified in artifact: the TTS shim precedes every app script.');
          }
        } catch (verifyError) {
          error = new Error(`Build verification failed: ${verifyError.message}`);
          sendLog(id, `BUILD_ERROR: ${error.message}`);
        }
      }
      if (!error && fs.existsSync(artifact)) {
        jobs[id] = { status: 'done', target, downloadUrl: `/api/jobs/${id}/artifact`, fileName: `app.${extension}` };
        sendLog(id, 'BUILD_COMPLETE');
      } else {
        const tail = (jobs[id].logs || []).slice(-35).join('\n');
        const reason = error?.message || `${extension.toUpperCase()} not found in dist/`;
        jobs[id] = { status: 'error', target, error: reason, diagnostic: tail, logs: jobs[id].logs || [] };
        sendLog(id, `BUILD_ERROR: ${reason}`);
      }
      if (logStreams[id] && !logStreams[id].writableEnded) logStreams[id].end();
      delete logStreams[id];
    }
  } catch (error) {
    cleanUploads(uploadedFiles);
    try { fs.unlinkSync(path.join(workDir, 'nitron-release.keystore')); } catch (_) {}
    jobs[id] = { status: 'error', target, error: error.message };
    sendLog(id, `BUILD_ERROR: ${error.message}`);
    if (logStreams[id] && !logStreams[id].writableEnded) logStreams[id].end();
    delete logStreams[id];
  }
});

app.get('/api/logs/:id', (req, res) => {
  const id = req.params.id;
  res.setHeader('Content-Type', 'text/event-stream'); res.setHeader('Cache-Control', 'no-cache'); res.setHeader('Connection', 'keep-alive'); res.flushHeaders();
  const job = jobs[id];
  if (!job) { res.write(`data: ${JSON.stringify('Unknown build job')}\n\n`); res.end(); return; }
  for (const line of (job.logs || [])) res.write(`data: ${JSON.stringify(line)}\n\n`);
  if (job.status === 'done') { res.write(`data: ${JSON.stringify('BUILD_COMPLETE')}\n\n`); res.end(); return; }
  if (job.status === 'error') { res.write(`data: ${JSON.stringify(`BUILD_ERROR: ${job.error || 'Build failed'}`)}\n\n`); res.end(); return; }
  logStreams[id] = res;
  req.on('close', () => { if (logStreams[id] === res) delete logStreams[id]; });
});
app.get('/api/jobs/:id', (req, res) => { const job = jobs[req.params.id]; if (!job) return res.status(404).json({ status: 'not_found' }); res.json({ ...job, logs: undefined }); });
app.get('/api/jobs/:id/artifact', (req, res) => {
  const job = jobs[req.params.id]; if (!job || job.status !== 'done') return res.status(404).send('Artifact not ready');
  const ext = job.target === 'zip' ? 'zip' : (job.target === 'aab' ? 'aab' : 'apk'); const artifact = path.join(buildsRoot, req.params.id, 'dist', `app.${ext}`);
  if (!fs.existsSync(artifact)) return res.status(404).send('Artifact not found');
  res.download(artifact, `forge-app.${ext}`);
});
app.get('/api/jobs/:id/apk', (req, res) => res.redirect(302, `/api/jobs/${encodeURIComponent(req.params.id)}/artifact`));

const PORT = Number(process.env.PORT) || 3000;
app.listen(PORT, '0.0.0.0', () => console.log(`Forge Studio build server listening on 0.0.0.0:${PORT}`));
