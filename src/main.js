const { app, BrowserWindow, ipcMain, shell, safeStorage, globalShortcut } = require("electron");
const path = require("path");
const fs = require("fs");
const http = require("http");
const net = require("net");
const crypto = require("crypto");

const REDIRECT_URI = "http://127.0.0.1:43821/callback";
const SCOPES = [
  "user-read-playback-state",
  "user-modify-playback-state",
  "user-read-currently-playing",
  "user-library-read",
  "user-library-modify"
].join(" ");

let win;
let authServer;
let autoUpdater=null; try{({autoUpdater}=require("electron-updater"));}catch{}
let updateState={status:"idle",version:""};
function sendUpdate(){win?.webContents.send("update:status",updateState);}
function setupAutoUpdate(){
  if(!app.isPackaged||!autoUpdater)return;
  autoUpdater.autoDownload=true; autoUpdater.autoInstallOnAppQuit=true;
  autoUpdater.on("update-available",i=>{updateState={status:"available",version:i?.version||""};writeLog("INFO","Update available",updateState.version);sendUpdate();});
  autoUpdater.on("update-downloaded",i=>{updateState={status:"downloaded",version:i?.version||""};writeLog("INFO","Update downloaded",updateState.version);sendUpdate();});
  autoUpdater.on("error",e=>writeLog("WARN","Auto update failed",e.message));
  autoUpdater.checkForUpdates().catch(e=>writeLog("WARN","Auto update check failed",e.message));
}
const configPath = () => path.join(app.getPath("userData"), "config.json");
const logPath = () => path.join(app.getPath("userData"), "deez-vinyl.log");

function writeLog(level, message, details = "") {
  try { fs.appendFileSync(logPath(), `[${new Date().toISOString()}] ${level}: ${message}${details ? " | "+details : ""}\n`, "utf8"); } catch {}
}
function readConfig(){ try{return JSON.parse(fs.readFileSync(configPath(),"utf8"));}catch{return {};}}
function writeConfig(cfg){fs.mkdirSync(path.dirname(configPath()),{recursive:true});fs.writeFileSync(configPath(),JSON.stringify(cfg,null,2));}
function encrypt(value){if(!value)return null;return safeStorage.isEncryptionAvailable()?{encrypted:true,value:safeStorage.encryptString(value).toString("base64")}:{encrypted:false,value};}
function decrypt(blob){if(!blob)return null;try{return blob.encrypted?safeStorage.decryptString(Buffer.from(blob.value,"base64")):blob.value;}catch{return null;}}
function b64url(buf){return buf.toString("base64").replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/g,"");}
function createVerifier(){return b64url(crypto.randomBytes(64));}
function createChallenge(v){return b64url(crypto.createHash("sha256").update(v).digest());}

async function readJsonSafe(res){try{const text=await res.text();if(!text)return null;try{return JSON.parse(text);}catch{return null;}}catch{return null;}}
async function tokenRequest(params){
  const res=await fetch("https://accounts.spotify.com/api/token",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:new URLSearchParams(params)});
  const data=await readJsonSafe(res);
  if(!res.ok)throw new Error(data?.error_description||data?.error||`Spotify token error (HTTP ${res.status})`);
  if(!data?.access_token)throw new Error("Spotify token error: unexpected response");
  return data;
}
async function getAccessToken(force=false){
  const cfg=readConfig(); const access=decrypt(cfg.accessToken);
  if(!force&&access&&cfg.expiresAt&&Date.now()<cfg.expiresAt-60000)return access;
  const refresh=decrypt(cfg.refreshToken); if(!refresh||!cfg.clientId)return null;
  const t=await tokenRequest({grant_type:"refresh_token",refresh_token:refresh,client_id:cfg.clientId});
  cfg.accessToken=encrypt(t.access_token); if(t.refresh_token)cfg.refreshToken=encrypt(t.refresh_token); cfg.expiresAt=Date.now()+(t.expires_in||3600)*1000; writeConfig(cfg); return t.access_token;
}
function getCooldownUntil(){return Number(readConfig().rateLimitUntil||0);}
function setCooldown(seconds){const cfg=readConfig();cfg.rateLimitUntil=Date.now()+Math.max(1,Number(seconds||1))*1000;writeConfig(cfg);return cfg.rateLimitUntil;}
function clearExpiredCooldown(){const cfg=readConfig();if(cfg.rateLimitUntil&&Date.now()>=cfg.rateLimitUntil){delete cfg.rateLimitUntil;writeConfig(cfg);}}
async function spotifyRequest(endpoint,options={},retry401=true){
  clearExpiredCooldown(); const until=getCooldownUntil(); if(Date.now()<until)throw new Error(`RATE_LIMIT:${Math.ceil((until-Date.now())/1000)}`);
  const token=await getAccessToken(); if(!token)throw new Error("NOT_AUTHENTICATED");
  writeLog("INFO",`${options.method||"GET"} ${endpoint}`);
  const res=await fetch(`https://api.spotify.com/v1${endpoint}`,{...options,headers:{Authorization:`Bearer ${token}`,"Content-Type":"application/json",...(options.headers||{})}});
  if(res.status===204)return null;
  if(res.status===429){const sec=Math.max(1,Number(res.headers.get("retry-after")||60));setCooldown(sec);writeLog("WARN","Spotify rate limit",`retry-after=${sec}`);throw new Error(`RATE_LIMIT:${sec}`);}
  if(res.status===401&&retry401){await getAccessToken(true);return spotifyRequest(endpoint,options,false);}
  if(!res.ok){let msg=`Spotify error ${res.status}`;const d=await readJsonSafe(res);msg=d?.error?.message||msg;writeLog("ERROR",`Spotify request failed ${res.status}`,msg);throw new Error(msg);}
  const data=await readJsonSafe(res);
  if(data===null&&res.status!==204)writeLog("WARN","Spotify returned a non-JSON body",`${options.method||"GET"} ${endpoint} status=${res.status}`);
  return data;
}
const FULL_DEFAULT={width:400,height:620};
const FULL_MIN={width:340,height:470};
const FULL_MAX={width:1200,height:1000};
const MINI_SIZE={width:360,height:470};
const MINI_MIN={width:330,height:430};
function savedFullSize(cfg){
  const clamp=(v,min,max,fallback)=>{const n=Number(v);return Number.isFinite(n)?Math.max(min,Math.min(max,Math.round(n))):fallback;};
  return {width:clamp(cfg.winW,FULL_MIN.width,FULL_MAX.width,FULL_DEFAULT.width),height:clamp(cfg.winH,FULL_MIN.height,FULL_MAX.height,FULL_DEFAULT.height)};
}
function createWindow(){
  const cfg=readConfig();
  const full=savedFullSize(cfg);
  win=new BrowserWindow({width:cfg.mini?MINI_SIZE.width:full.width,height:cfg.mini?MINI_SIZE.height:full.height,minWidth:cfg.mini?MINI_MIN.width:FULL_MIN.width,minHeight:cfg.mini?MINI_MIN.height:FULL_MIN.height,frame:false,transparent:true,resizable:true,alwaysOnTop:!!cfg.pinned,backgroundColor:"#00000000",webPreferences:{preload:path.join(__dirname,"preload.js"),contextIsolation:true,nodeIntegration:false}});
  let saveTimer=null;
  const saveFullSize=()=>{if(!win||win.isDestroyed())return;const c=readConfig();if(c.mini)return;const [w,h]=win.getSize();if(w===c.winW&&h===c.winH)return;c.winW=w;c.winH=h;writeConfig(c);};
  win.on("resize",()=>{clearTimeout(saveTimer);saveTimer=setTimeout(saveFullSize,400);});
  win.on("close",saveFullSize);
  win.loadFile(path.join(__dirname,"index.html"));
}

ipcMain.handle("config:get",()=>{const c=readConfig();return{clientId:c.clientId||"",authenticated:!!decrypt(c.refreshToken),redirectUri:REDIRECT_URI};});
ipcMain.handle("auth:start",async(_e,clientId)=>{
  clientId=String(clientId||"").trim();if(!clientId)throw new Error("חסר Client ID");
  const verifier=createVerifier(),state=b64url(crypto.randomBytes(20)),cfg=readConfig();Object.assign(cfg,{clientId,pkceVerifier:encrypt(verifier),oauthState:state});writeConfig(cfg);
  if(authServer)authServer.close();
  authServer=http.createServer(async(req,res)=>{try{const url=new URL(req.url,REDIRECT_URI);if(url.pathname!=="/callback")return;const code=url.searchParams.get("code"),returned=url.searchParams.get("state"),error=url.searchParams.get("error"),current=readConfig();if(error)throw new Error(error);if(!code||returned!==current.oauthState)throw new Error("OAuth state mismatch");const t=await tokenRequest({grant_type:"authorization_code",code,redirect_uri:REDIRECT_URI,client_id:current.clientId,code_verifier:decrypt(current.pkceVerifier)});current.accessToken=encrypt(t.access_token);current.refreshToken=encrypt(t.refresh_token);current.expiresAt=Date.now()+t.expires_in*1000;delete current.pkceVerifier;delete current.oauthState;writeConfig(current);res.writeHead(200,{"Content-Type":"text/html; charset=utf-8"});res.end("<h2 style='font-family:sans-serif'>Deez Vinyl connected. You can close this tab.</h2>");win?.webContents.send("auth:complete");}catch(err){res.writeHead(400,{"Content-Type":"text/plain; charset=utf-8"});res.end(err.message);win?.webContents.send("auth:error",err.message);}finally{setTimeout(()=>{authServer?.close();authServer=null;},800);}});
  await new Promise((resolve,reject)=>{authServer.once("error",err=>{authServer=null;reject(new Error(`לא ניתן לפתוח את פורט החיבור 43821: ${err.message}`));});authServer.listen(43821,"127.0.0.1",resolve);});
  const u=new URL("https://accounts.spotify.com/authorize");u.search=new URLSearchParams({client_id:clientId,response_type:"code",redirect_uri:REDIRECT_URI,scope:SCOPES,code_challenge_method:"S256",code_challenge:createChallenge(verifier),state}).toString();await shell.openExternal(u.toString());return true;
});
ipcMain.handle("auth:logout",()=>{const c=readConfig();delete c.accessToken;delete c.refreshToken;delete c.expiresAt;writeConfig(c);return true;});

ipcMain.handle("player:get",()=>spotifyRequest("/me/player"));
ipcMain.handle("player:queue",()=>spotifyRequest("/me/player/queue"));
ipcMain.handle("player:devices",()=>spotifyRequest("/me/player/devices"));
ipcMain.handle("player:transfer",(_e,id,play=true)=>spotifyRequest("/me/player",{method:"PUT",body:JSON.stringify({device_ids:[id],play:!!play})}));
ipcMain.handle("player:play",()=>spotifyRequest("/me/player/play",{method:"PUT"}));
ipcMain.handle("player:pause",()=>spotifyRequest("/me/player/pause",{method:"PUT"}));
ipcMain.handle("player:next",()=>spotifyRequest("/me/player/next",{method:"POST"}));
ipcMain.handle("player:previous",()=>spotifyRequest("/me/player/previous",{method:"POST"}));
ipcMain.handle("player:seek",(_e,ms)=>spotifyRequest(`/me/player/seek?position_ms=${Math.max(0,Math.round(ms))}`,{method:"PUT"}));
ipcMain.handle("player:volume",(_e,v)=>spotifyRequest(`/me/player/volume?volume_percent=${Math.max(0,Math.min(100,Math.round(v)))}`,{method:"PUT"}));
ipcMain.handle("player:shuffle",(_e,on)=>spotifyRequest(`/me/player/shuffle?state=${!!on}`,{method:"PUT"}));
ipcMain.handle("player:repeat",(_e,mode)=>spotifyRequest(`/me/player/repeat?state=${encodeURIComponent(mode)}`,{method:"PUT"}));
const lyricsCache=new Map();
function parseLrc(lrc){const lines=[];for(const raw of String(lrc||"").split(/\r?\n/)){const tags=[...raw.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)];if(!tags.length)continue;const text=raw.replace(/\[[^\]]*\]/g,"").trim();for(const m of tags)lines.push({time:Math.round((Number(m[1])*60+Number(m[2]))*1000),text});}return lines.sort((a,b)=>a.time-b.time);}
ipcMain.handle("lyrics:get",async(_e,track)=>{
  const t=track||{};const key=String(t.id||`${t.name}|${t.artist}|${t.album}`);
  if(lyricsCache.has(key))return lyricsCache.get(key);
  let result={synced:[],plain:""};
  try{
    const q=new URLSearchParams({track_name:String(t.name||""),artist_name:String(t.artist||""),album_name:String(t.album||""),duration:String(Math.max(0,Math.round(Number(t.durationMs||0)/1000)))});
    const res=await fetch(`https://lrclib.net/api/get?${q}`,{headers:{"User-Agent":"DeezVinyl/7.0 (https://github.com/danieldorfman/Deez-Vinyl)"}});
    if(res.ok){const d=await readJsonSafe(res);if(d)result={synced:parseLrc(d.syncedLyrics),plain:d.instrumental?"":(d.plainLyrics||"")};}
    else writeLog("INFO","Lyrics not found",`${t.artist||""} - ${t.name||""}`);
  }catch(e){writeLog("WARN","Lyrics fetch failed",e.message);}
  lyricsCache.set(key,result);return result;
});
ipcMain.handle("audio-features:get",(_e,id)=>spotifyRequest(`/audio-features/${encodeURIComponent(id)}`));
ipcMain.handle("update:status",()=>updateState);
ipcMain.handle("update:install",()=>{if(app.isPackaged&&autoUpdater&&updateState.status==="downloaded")autoUpdater.quitAndInstall();return true;});
ipcMain.handle("library:contains",async(_e,id)=>{const r=await spotifyRequest(`/me/tracks/contains?ids=${encodeURIComponent(id)}`);return !!r?.[0];});
ipcMain.handle("library:set",(_e,id,saved)=>spotifyRequest(`/me/tracks?ids=${encodeURIComponent(id)}`,{method:saved?"PUT":"DELETE"}));
ipcMain.handle("rate-limit:get",()=>{clearExpiredCooldown();const until=getCooldownUntil();return{until,seconds:Math.max(0,Math.ceil((until-Date.now())/1000))};});

/* ---- Global media keys ---- */
let mediaKeysOn=false,lastPlayingState=false;
async function mediaCmd(endpoint,method){try{await spotifyRequest(endpoint,{method});}catch{}}
function mediaPlayPause(){if(lastPlayingState)mediaCmd("/me/player/pause","PUT");else mediaCmd("/me/player/play","PUT");}
function applyMediaKeys(){
  const want=readConfig().mediaKeys!==false;
  if(want&&!mediaKeysOn){
    const reg=(acc,fn)=>{try{globalShortcut.register(acc,fn);}catch{}};
    reg("MediaPlayPause",mediaPlayPause);
    reg("MediaNextTrack",()=>mediaCmd("/me/player/next","POST"));
    reg("MediaPreviousTrack",()=>mediaCmd("/me/player/previous","POST"));
    reg("MediaStop",()=>mediaCmd("/me/player/pause","PUT"));
    mediaKeysOn=true;
  }else if(!want&&mediaKeysOn){
    try{globalShortcut.unregisterAll();}catch{}
    mediaKeysOn=false;
  }
}

/* ---- Discord Rich Presence (manual IPC, no dependencies) ---- */
let presenceData=null,discordSocket=null,discordReady=false,discordConnecting=false,discordRetryAt=0,discordClientId="";
function discordWanted(){const c=readConfig();return !!c.discordPresence&&!!String(c.discordId||"").trim();}
function discordPipePath(){if(process.platform==="win32")return "\\\\.\\pipe\\discord-ipc-0";const base=process.env.XDG_RUNTIME_DIR||process.env.TMPDIR||"/tmp";return path.join(base,"discord-ipc-0");}
function discordSendRaw(op,obj){
  if(!discordSocket||discordSocket.destroyed)return false;
  try{const payload=Buffer.from(JSON.stringify(obj),"utf8");const head=Buffer.alloc(8);head.writeInt32LE(op,0);head.writeInt32LE(payload.length,4);discordSocket.write(Buffer.concat([head,payload]));return true;}catch{return false;}
}
function buildActivity(){
  const p=presenceData;if(!p||!p.trackId)return null;
  const act={details:String(p.name||"Unknown"),state:String(p.artist||""),assets:{large_text:String(p.album||"Deez Vinyl")},instance:false};
  if(p.playing)act.timestamps={start:Date.now()-Math.max(0,Number(p.progressMs||0))};
  return act;
}
function pushActivity(){
  if(!discordWanted())return;
  if(!discordReady){discordConnect();return;}
  discordSendRaw(1,{cmd:"SET_ACTIVITY",args:{pid:process.pid,activity:buildActivity()},nonce:String(Date.now())});
}
function discordConnect(){
  if(discordSocket||discordConnecting||!discordWanted())return;
  if(Date.now()<discordRetryAt)return;
  discordConnecting=true;discordClientId=String(readConfig().discordId||"").trim();
  let sock=null;
  try{sock=net.createConnection(discordPipePath());}catch{discordConnecting=false;discordRetryAt=Date.now()+20000;return;}
  discordSocket=sock;let buf=Buffer.alloc(0),dropped=false;
  const drop=()=>{if(dropped)return;dropped=true;if(discordSocket===sock)discordSocket=null;discordReady=false;discordConnecting=false;discordRetryAt=Date.now()+20000;try{sock.destroy();}catch{}};
  sock.on("connect",()=>{discordConnecting=false;discordSendRaw(0,{v:1,client_id:discordClientId});});
  sock.on("data",chunk=>{
    buf=Buffer.concat([buf,chunk]);
    while(buf.length>=8){
      const len=buf.readInt32LE(4);if(buf.length<8+len)break;
      const raw=buf.subarray(8,8+len).toString("utf8");buf=buf.subarray(8+len);
      let msg=null;try{msg=JSON.parse(raw);}catch{}
      if(msg&&msg.evt==="READY"){discordReady=true;pushActivity();}
    }
  });
  sock.on("error",drop);
  sock.on("close",drop);
}
function discordApply(){
  if(!discordWanted()){
    if(discordSocket){
      if(discordReady)discordSendRaw(1,{cmd:"SET_ACTIVITY",args:{pid:process.pid,activity:null},nonce:String(Date.now())});
      const s=discordSocket;discordSocket=null;discordReady=false;try{s.destroy();}catch{}
    }
    return;
  }
  const id=String(readConfig().discordId||"").trim();
  if(discordSocket&&discordClientId!==id){const s=discordSocket;discordSocket=null;discordReady=false;try{s.destroy();}catch{}}
  if(discordReady)pushActivity();else discordConnect();
}
ipcMain.on("presence:update",(_e,p)=>{
  if(!p||!p.trackId){presenceData=null;lastPlayingState=false;}
  else presenceData={trackId:String(p.trackId),name:String(p.name||""),artist:String(p.artist||""),album:String(p.album||""),playing:!!p.playing,progressMs:Number(p.progressMs||0),tempo:Number(p.tempo||0)},lastPlayingState=!!p.playing;
  presenceReceivedAt=Date.now();
  publishNowPlaying();
  pushActivity();
});

/* ---- Now-playing file (DEEZ desktop cat dances to this) ---- */
const nowPlayingPath=()=>path.join(app.getPath("userData"),"now-playing.json");
let presenceReceivedAt=0;
function publishNowPlaying(){
  const p=presenceData;
  const data={
    isPlaying:!!p?.playing&&!!p?.trackId,
    tempo:p&&Number(p.tempo)>0?Number(p.tempo):0,
    trackId:p?.trackId||"",
    progressMs:p?Math.max(0,Math.round(Number(p.progressMs||0)+(p.playing?Date.now()-presenceReceivedAt:0))):0,
    updatedAt:Date.now()
  };
  try{const tmp=nowPlayingPath()+".tmp";fs.writeFileSync(tmp,JSON.stringify(data),"utf8");fs.renameSync(tmp,nowPlayingPath());}catch{}
}

ipcMain.handle("window:minimize",()=>win?.minimize());
ipcMain.handle("window:close",()=>win?.close());
ipcMain.handle("window:pin",(_e,v)=>{win?.setAlwaysOnTop(!!v);const c=readConfig();c.pinned=!!v;writeConfig(c);return !!v;});
ipcMain.handle("window:mini",(_e,v)=>{const c=readConfig();c.mini=!!v;writeConfig(c);if(win){if(v){win.setMinimumSize(MINI_MIN.width,MINI_MIN.height);win.setSize(MINI_SIZE.width,MINI_SIZE.height,true);}else{const full=savedFullSize(c);win.setMinimumSize(FULL_MIN.width,FULL_MIN.height);win.setSize(full.width,full.height,true);}}return !!v;});
ipcMain.handle("startup:get",()=>app.getLoginItemSettings().openAtLogin);
ipcMain.handle("startup:set",(_e,v)=>{app.setLoginItemSettings({openAtLogin:!!v,path:process.execPath});return app.getLoginItemSettings().openAtLogin;});

ipcMain.handle("logs:open",async()=>{try{if(!fs.existsSync(logPath()))fs.writeFileSync(logPath(),"","utf8");await shell.openPath(logPath());return true;}catch{return false;}});
ipcMain.handle("logs:clear",()=>{try{fs.writeFileSync(logPath(),"","utf8");return true;}catch{return false;}});
const SLEEP_CHOICES=[0,15,30,45,60];
ipcMain.handle("settings:get",()=>{const c=readConfig();return{rotationSeconds:Number(c.rotationSeconds||8),compact:!!c.compact,glow:c.glow!==false,rgb:c.rgb!==false,cat:c.cat!==false,lyrics:c.lyrics!==false,sleepMinutes:SLEEP_CHOICES.includes(Number(c.sleepMinutes))?Number(c.sleepMinutes):0,mediaKeys:c.mediaKeys!==false,discord:!!c.discordPresence,discordId:String(c.discordId||""),mini:!!c.mini,pinned:!!c.pinned,startup:app.getLoginItemSettings().openAtLogin};});
ipcMain.handle("settings:set",(_e,s)=>{const c=readConfig();Object.assign(c,{rotationSeconds:Math.max(3,Math.min(20,Number(s.rotationSeconds||8))),compact:!!s.compact,glow:s.glow!==false,rgb:s.rgb!==false,cat:s.cat!==false,lyrics:s.lyrics!==false,sleepMinutes:SLEEP_CHOICES.includes(Number(s.sleepMinutes))?Number(s.sleepMinutes):0,mediaKeys:s.mediaKeys!==false,discordPresence:!!s.discord,discordId:String(s.discordId||"").trim().slice(0,40),mini:!!s.mini});writeConfig(c);applyMediaKeys();discordApply();return true;});

app.whenReady().then(()=>{createWindow();setupAutoUpdate();applyMediaKeys();discordApply();setInterval(()=>{if(discordWanted()&&!discordSocket&&!discordConnecting)discordConnect();},15000);setInterval(()=>{if(presenceData?.playing)publishNowPlaying();},5000);});
app.on("will-quit",()=>{presenceData=null;publishNowPlaying();try{globalShortcut.unregisterAll();}catch{}if(discordSocket){try{discordSocket.destroy();}catch{}discordSocket=null;}});
app.on("window-all-closed",()=>{if(process.platform!=="darwin")app.quit();});
app.on("activate",()=>{if(BrowserWindow.getAllWindows().length===0)createWindow();});
