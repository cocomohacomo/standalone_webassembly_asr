const $=s=>document.querySelector(s);
const TRANSCRIPT_KEY="vnnTranscript";
const AUDIO_DB="vnn-local-data",AUDIO_STORE="recordings";
function openLocalDb(){return new Promise((resolve,reject)=>{const req=indexedDB.open(AUDIO_DB,1);req.onupgradeneeded=()=>{if(!req.result.objectStoreNames.contains(AUDIO_STORE))req.result.createObjectStore(AUDIO_STORE)};req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error)})}
async function saveAudioLocally(blob){if(!blob)return;const db=await openLocalDb();await new Promise((resolve,reject)=>{const tx=db.transaction(AUDIO_STORE,"readwrite");tx.objectStore(AUDIO_STORE).put(blob,"latest");tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error)});db.close()}
async function loadAudioLocally(){const db=await openLocalDb();const blob=await new Promise((resolve,reject)=>{const tx=db.transaction(AUDIO_STORE,"readonly");const req=tx.objectStore(AUDIO_STORE).get("latest");req.onsuccess=()=>resolve(req.result||null);req.onerror=()=>reject(req.error)});db.close();return blob}
async function clearAudioLocally(){try{const db=await openLocalDb();await new Promise((resolve,reject)=>{const tx=db.transaction(AUDIO_STORE,"readwrite");tx.objectStore(AUDIO_STORE).delete("latest");tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error)});db.close()}catch(error){console.warn("Local audio cleanup failed",error)}}
let transcriptPersistTimer=0;
function flushTranscriptPersistence(){
 if(transcriptPersistTimer){clearTimeout(transcriptPersistTimer);transcriptPersistTimer=0}
 if(transcriptTypingTimer){clearTimeout(transcriptTypingTimer);transcriptTypingTimer=0}
 while(transcriptQueue.length){const job=transcriptQueue.shift();textArea.setRangeText(job.text,job.position,job.position,"preserve")}
 try{
  const normalized=normalizeTranscriptText(textArea.value);
  if(normalized!==textArea.value){textArea.value=normalized;fitTranscriptArea();transcriptLogicalLength=normalized.length}
  localStorage.setItem(TRANSCRIPT_KEY,normalized);
  localStorage.setItem("vnnTranscriptSegments",JSON.stringify(transcriptSegments));
 }catch(error){console.warn("Transcript persistence failed",error)}
}
function persistTranscript(){
 if(transcriptPersistTimer)clearTimeout(transcriptPersistTimer);
 transcriptPersistTimer=setTimeout(flushTranscriptPersistence,350);
}
addEventListener("pagehide",flushTranscriptPersistence);

const recordBtn=$("#recordBtn"),stopBtn=$("#stopBtn"),timerEl=$("#timer"),statusText=$("#statusText"),dot=$("#recordDot"),textArea=$("#text"),audioEl=$("#audio"),historyEl=$("#history");
const installBtn=$("#installBtn");
const appVersion=$("#appVersion");
fetch("./VERSION").then(r=>r.ok?r.text():Promise.reject()).then(v=>{appVersion.textContent=v.trim();document.title="文字起こしアプリ v"+v.trim()}).catch(()=>{appVersion.textContent="0.1.0";document.title="文字起こしアプリ v0.1.0"});
const settingsDefaults={audioInputMode:"mic",saveAudio:true,timestamps:false,speakerDisplay:false,insertPosition:"bottom",transcriptMode:"view",vadSensitivity:"0.25",minSilence:"0.5",maxPaths:"8",dictionary:[],speakers:[]};
let settings={...settingsDefaults};
try{settings={...settingsDefaults,...JSON.parse(localStorage.getItem("vnnSettings")||"{}")}}catch{}
function persistSettings(){localStorage.setItem("vnnSettings",JSON.stringify(settings))}
function renderSettingsListsOnce(){
 const render=(id,items,key)=>{const root=$(id);root.innerHTML="";items.forEach((value,i)=>{const row=document.createElement("div");row.className="list-item";const span=document.createElement("span");span.textContent=value;const remove=document.createElement("button");remove.textContent="削除";remove.onclick=()=>{settings[key].splice(i,1);persistSettings();renderSettingsListsOnce()};row.append(span,remove);root.append(row)})};
 render("#dictionaryList",settings.dictionary,"dictionary");const speakerRoot=$("#speakerList");speakerRoot.innerHTML="";settings.speakers.forEach((name,i)=>{const row=document.createElement("div"),label=document.createElement("span"),remove=document.createElement("button");row.className="list-item";label.textContent="話者"+(i+1)+" (ID "+i+"): "+name;remove.textContent="削除";remove.onclick=()=>{settings.speakers.splice(i,1);persistSettings();renderSettingsListsOnce()};row.append(label,remove);speakerRoot.append(row)});
}
let selectedTranscriptRange={start:0,end:0};
function openSettings(){selectedTranscriptRange={start:textArea.selectionStart??0,end:textArea.selectionEnd??0};$("#audioInputModeSetting").value=settings.audioInputMode||"mic";$("#insertPositionSetting").value=settings.insertPosition||"bottom";$("#transcriptModeSetting").value=settings.transcriptMode||"view";$("#saveAudioSetting").checked=!!settings.saveAudio;$("#timestampSetting").checked=!!settings.timestamps;$("#speakerDisplaySetting").checked=!!settings.speakerDisplay;$("#vadSensitivity").value=settings.vadSensitivity;$("#minSilence").value=settings.minSilence;$("#maxPaths").value=settings.maxPaths;renderSettingsListsOnce();renderSpeakerProfiles();$("#settingsPanel").classList.add("open")}
function closeSettings(){$("#settingsPanel").classList.remove("open")}

let recorder=null,chunks=[],audioBlob=null,audioUrl=null,startedAt=0,timerId=null,deferredInstallPrompt=null,recordingFinalizing=false;
let activeAudioSource=null,audioInputMode=settings.audioInputMode||"mic";
let transcriptSegments=[],internalTranscriptUpdate=false,settingsDirty=false;let transcriptLogicalLength=0;const transcriptQueue=[];let transcriptTypingTimer=0;
function normalizeTranscriptText(value){
 let text=String(value??"");
 for(let pass=0;pass<4;pass++){
  const normalized=text
   .replace(/\\+u000d\\+u000a/gi,"\n")
   .replace(/\\+u000a/gi,"\n")
   .replace(/\\+u000d/gi,"\n")
   .replace(/\\+r\\+n/gi,"\n")
   .replace(/\\+n/gi,"\n")
   .replace(/\\+r/gi,"\n");
  if(normalized===text)break;
  text=normalized;
 }
 return text.replace(/\r\n?/g,"\n");
}
try{const storedTranscript=localStorage.getItem(TRANSCRIPT_KEY)||"";textArea.value=normalizeTranscriptText(storedTranscript);transcriptSegments=JSON.parse(localStorage.getItem("vnnTranscriptSegments")||"[]");if(textArea.value!==storedTranscript){transcriptSegments=[];localStorage.setItem("vnnTranscriptSegments","[]");localStorage.setItem(TRANSCRIPT_KEY,textArea.value)}}catch{transcriptSegments=[]}transcriptLogicalLength=textArea.value.length;fitTranscriptArea();
async function restoreSavedAudio(){if(!settings.saveAudio)return;try{const blob=await loadAudioLocally();if(!blob)return;attachAudioBlob(blob);status("保存済み音声を準備しました")}catch(error){console.warn("Saved audio restore failed",error)}}

let asrWorker=null,audioContext=null,mediaStream=null,sourceNode=null,workletNode=null,asrReady=false,asrStarting=null,pendingAsrFlush=null;
const MODEL_READY_KEY="vnnAsrModelReady",MODEL_READY_VALUE="13b4596";
function hasConfirmedModelSetup(){try{return localStorage.getItem(MODEL_READY_KEY)===MODEL_READY_VALUE}catch{return false}}
function markModelSetupReady(){try{localStorage.setItem(MODEL_READY_KEY,MODEL_READY_VALUE)}catch(error){console.warn("Model-ready marker persistence failed",error)}}
let enrollmentChunks=[],enrollmentSamples=0,speakerProfiles=[];const ENROLLMENT_MAX_SAMPLES=16000*10;
const MODEL_REV="13b4596";
const MODEL_BASE="https://huggingface.co/DeL-TaiseiOzaki/sherpa-onnx-zipformer-ja-reazonspeech-2024-08-01/resolve/"+MODEL_REV+"/";
const MODEL_FILES=[
 // Prefer same-origin bundled assets. After first verified download, the Worker stores model bytes in Cache Storage for offline reuse.
 {url:"./models/ja/tokens.txt",fallbackUrl:MODEL_BASE+"tokens.txt",path:"ja/tokens.txt"},
 {url:"./models/silero_vad.onnx",fallbackUrl:"https://huggingface.co/daxpatel235/silero-vad/resolve/main/silero_vad.onnx",path:"silero_vad.onnx",sha256:"9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6"},
 {url:"./models/ja/encoder-epoch-99-avg-1.int8.onnx",fallbackUrl:MODEL_BASE+"encoder-epoch-99-avg-1.int8.onnx",path:"ja/encoder-epoch-99-avg-1.int8.onnx"},
 {url:"./models/ja/decoder-epoch-99-avg-1.onnx",fallbackUrl:MODEL_BASE+"decoder-epoch-99-avg-1.onnx",path:"ja/decoder-epoch-99-avg-1.onnx"},
 {url:"./models/ja/joiner-epoch-99-avg-1.onnx",fallbackUrl:MODEL_BASE+"joiner-epoch-99-avg-1.onnx",path:"ja/joiner-epoch-99-avg-1.onnx"},
 {url:"./models/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx",fallbackUrl:"https://huggingface.co/csukuangfj/speaker-embedding-models/resolve/8be2a75c9ed7a590538b268e46fbb65e1aa9d208/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx",path:"3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx",sha256:"f682b514c05d947ee3fa91cd6ec6c5c7543479a128373fa29b1faedccd21fd11"}
];
function fmt(ms){const sec=Math.floor(ms/1000);return String(Math.floor(sec/60)).padStart(2,"0")+":"+String(sec%60).padStart(2,"0")}
function status(s,active=false){
 const track=statusText.querySelector(".status-track")||statusText;
 track.textContent=String(s??"");
 statusText.classList.remove("is-marquee");
 track.style.animationDuration="";
 requestAnimationFrame(()=>{
  const overflow=track.scrollWidth>statusText.clientWidth+2;
  if(overflow){
   const label=String(s??"");
   track.textContent=label+"　　　"+label;
   const duration=Math.max(8,Math.min(30,label.length*0.42));
   track.style.setProperty("--marquee-duration",duration+"s");
   statusText.classList.add("is-marquee");
  }
 });
 dot.classList.toggle("active",active);
}
function fitTranscriptArea(){
 textArea.style.height="auto";
 textArea.style.height=Math.max(textArea.scrollHeight,Math.ceil(parseFloat(getComputedStyle(textArea).lineHeight)*2))+"px";
}
function typeNextTranscriptCharacter(){
 transcriptTypingTimer=0;
 const job=transcriptQueue.shift();
 if(!job)return;
 const pageScrollY=window.scrollY,areaScrollTop=textArea.scrollTop;
 textArea.setRangeText(job.text,job.position,job.position,"preserve");
 fitTranscriptArea();textArea.scrollTop=areaScrollTop;
 if(window.scrollY!==pageScrollY)window.scrollTo(0,pageScrollY);
 persistTranscript();
 if(transcriptQueue.length)transcriptTypingTimer=setTimeout(typeNextTranscriptCharacter,0);
}
function enqueueTranscriptUtterance(stamp,speakerLabel,recognizedText,event){
 const top=(settings.insertPosition||"bottom")==="top",hasText=transcriptLogicalLength>0;
 const content=top?stamp+speakerLabel+recognizedText+(hasText?"\n":""):(hasText?"\n":"")+stamp+speakerLabel+recognizedText;
 const insertionPosition=top?0:transcriptLogicalLength;
 if(top&&hasText)for(const segment of transcriptSegments){segment.start+=content.length;segment.end+=content.length;segment.labelStart+=content.length;segment.labelEnd+=content.length}
 const labelStart=top?stamp.length:insertionPosition+(hasText?1:0)+stamp.length,start=labelStart+speakerLabel.length;
 transcriptSegments.push({t0:Number(event.t0)||0,t1:Number(event.t1)||0,start,end:start+recognizedText.length,labelStart,labelEnd:start,speaker:String(event.speaker??"").trim(),speakerName:event.speakerStatus==="identified"?String(event.speakerName||""):""});
 transcriptSegments.sort((a,b)=>a.start-b.start);transcriptLogicalLength+=content.length;
 transcriptQueue.push({text:content,position:insertionPosition});
 if(!transcriptTypingTimer)transcriptTypingTimer=setTimeout(typeNextTranscriptCharacter,0);
 updatePlaybackAvailability();
}
function setTimer(){timerEl.textContent=fmt(Date.now()-startedAt)}
function cleanUrl(){if(audioUrl){URL.revokeObjectURL(audioUrl);audioUrl=null}}
function attachAudioBlob(blob){if(!blob)return;stopChunkPlayback();audioBlob=blob;cleanUrl();audioUrl=URL.createObjectURL(blob);audioEl.preload="none";audioEl.src=audioUrl;audioEl.load();audioEl.classList.add("hide");$("#downloadAudioBtn").disabled=false;updatePlaybackAvailability();}
function workerMessage({data}){
 if(data.type==="log")return;
 if(data.type==="flushed"){if(pendingAsrFlush?.worker===asrWorker)pendingAsrFlush.resolve();return}
 if(data.type==="error"&&pendingAsrFlush?.worker===asrWorker)pendingAsrFlush.reject(new Error(data.message||"ASR flush failed"));
 if(data.type==="options-effective"){try{const parsed=JSON.parse(data.options);console.info("ASR effective options",parsed);status("ASR設定を読み込みました")}catch(error){console.error("ASR option diagnostic parse failed",data.options,error);status("ASR設定の診断に失敗しました")}return;}
 if(data.type==="model-file-ready"){status("モデル準備 "+data.completed+"/"+data.total+"："+data.path.split("/").pop(),true);return}
 if(data.type==="model-cache-hit"){status("端末内モデルを復元中… "+data.path.split("/").pop(),true);return}
 if(data.type==="model-cached"){status("モデルを端末に保存しました："+data.path.split("/").pop(),true);return}
 if(data.type==="models-ready"){status("全"+data.count+"モデルを端末内に保存しました");return}
 if(data.type==="speaker-profiles"){try{speakerProfiles=JSON.parse(data.profiles||"[]");renderSpeakerProfiles()}catch(e){console.warn(e)}return}
 if(data.type==="speaker-enrolled"){try{speakerProfiles=JSON.parse(data.profiles||"[]");renderSpeakerProfiles();asrWorker?.postMessage({type:"speaker-save"})}catch{}status("声紋を登録しました ("+data.added+" サンプル)");return}
 if(data.type==="speaker-saved"){status("声紋を暗号化して端末に保存しました");return}
 if(data.type==="speaker-labeled"){status("選択区間の話者ラベルを更新しました");return}
 if(data.type==="speaker-relabeled"){status("会議全体の話者ラベルを再判定しました");return}
 if(data.type==="speaker-merged"){status("話者を統合しました");return}
 if(data.type==="speaker-capabilities"&&(!data.diarization||!data.voiceprint)){status("話者識別機能を初期化できませんでした");return}
 if(data.type==="ready"){asrReady=true;markModelSetupReady();asrWorker?.postMessage({type:"speaker-profiles"});status("日本語音声認識・話者識別の準備完了");return}
 if(data.type==="asr-event"){
  const event=data.event||{};
  if(event.type===9){const seg=transcriptSegments.find(x=>Math.abs(x.t0-Number(event.t0))<0.03&&Math.abs(x.t1-Number(event.t1))<0.03);if(seg){const label=settings.speakerDisplay?(event.speakerName?"["+event.speakerName+"] ":event.speaker?"["+event.speaker+"] ":""):"";const oldLength=seg.labelEnd-seg.labelStart;internalTranscriptUpdate=true;textArea.setRangeText(label,seg.labelStart,seg.labelEnd,"preserve");const delta=label.length-oldLength;seg.labelEnd=seg.labelStart+label.length;seg.start+=delta;seg.end+=delta;seg.speaker=event.speaker||"";seg.speakerName=event.speakerName||"";for(const item of transcriptSegments){if(item!==seg&&item.start>=seg.end-delta){item.start+=delta;item.end+=delta;item.labelStart+=delta;item.labelEnd+=delta}}internalTranscriptUpdate=false;persistTranscript()}return}
  if(event.type===8){status("複数話者の重なりを検出しました");return}
  if(event.text&&event.text.trim()){
    if(event.type===2){const stamp=settings.timestamps?"["+new Date().toLocaleTimeString("ja-JP",{hour:"2-digit",minute:"2-digit",second:"2-digit"})+"] ":"";const speakerId=String(event.speaker??"").trim();const speakerName=event.speakerStatus==="identified"?String(event.speakerName||""):"";const speakerLabel=settings.speakerDisplay?(speakerName?"["+speakerName+"] ":speakerId?"["+speakerId+"] ":""):"";const recognizedText=normalizeTranscriptText(event.text).trim();enqueueTranscriptUtterance(stamp,speakerLabel,recognizedText,event)}
   else if(event.type===1){status("認識中… "+event.text.trim(),true)}
  }
  return;
 }
 if(data.type==="error"){status("ASRエラー: "+data.message);console.error(data.message);return}
 if(data.type==="accepted"||data.type==="flushed"||data.type==="closed")return;
}
async function ensureAsr(){
 if(asrReady&&settingsDirty){asrWorker?.terminate();asrWorker=null;asrReady=false;settingsDirty=false;}
 if(asrReady)return;
 if(asrStarting)return asrStarting;
 asrStarting=(async()=>{
  if(!window.Worker||!window.AudioWorkletNode||!window.AudioContext)throw new Error("このブラウザはAudioWorklet/Workerに対応していません");
  asrWorker=new Worker("./web/wasm/asr-worker.js");
  asrWorker.onmessage=workerMessage;
  asrWorker.onerror=e=>{const detail=e.message||"unknown worker error";if(pendingAsrFlush?.worker===asrWorker)pendingAsrFlush.reject(new Error(detail));status("Workerエラー: "+detail);console.error("ASR_WORKER_ERROR",detail,e.filename||"",e.lineno||0)};
  const ready=new Promise((resolve,reject)=>{
   const timeout=setTimeout(()=>reject(new Error("WASM/モデル初期化がタイムアウトしました")),15*60*1000);
   const cleanup=()=>{clearTimeout(timeout);asrWorker?.removeEventListener("message",listener);asrWorker?.removeEventListener("error",workerError)};
   const listener=({data})=>{
    if(data.type==="ready"){cleanup();resolve()}
    if(data.type==="error"){cleanup();reject(new Error(data.message))}
   };
   const workerError=(event)=>{cleanup();reject(new Error("ASR Worker startup failed: "+(event.message||"worker error")))};
   asrWorker.addEventListener("message",listener);
   asrWorker.addEventListener("error",workerError);
  });
  asrWorker.postMessage({
   type:"init",
   wasmJsUrl:new URL("./web/wasm/dist/sherpa_embed_asr_wasm.js",location.href).toString(),
   wasmBaseUrl:new URL("./web/wasm/dist/",location.href).toString(),
   modelRoot:"/models",modelSubdir:"ja",modelFiles:MODEL_FILES,
   vadModelPath:"/models/silero_vad.onnx",
   modelPaths:{tokens:"tokens.txt",encoder:"encoder-epoch-99-avg-1.int8.onnx",decoder:"decoder-epoch-99-avg-1.onnx",joiner:"joiner-epoch-99-avg-1.onnx"},options:"vad_threshold="+settings.vadSensitivity+";vad_min_silence="+settings.minSilence+";max_active_paths="+settings.maxPaths
  });
  await ready;
 })();
 try{await asrStarting}catch(error){
  asrWorker?.terminate();asrWorker=null;asrReady=false;
  throw error;
 }finally{asrStarting=null}
}
async function startLivePcm(stream){
 if(!audioContext)audioContext=new AudioContext({latencyHint:"interactive"});
 if(audioContext.state==="suspended")await audioContext.resume();
 await audioContext.audioWorklet.addModule("./web/wasm/pcm-worklet.js");
 sourceNode=audioContext.createMediaStreamSource(stream);
 workletNode=new AudioWorkletNode(audioContext,"pcm-16k-processor",{numberOfInputs:1,numberOfOutputs:1,channelCount:1});
 workletNode.port.onmessage=({data})=>{if(data.type!=="pcm"||!asrReady)return;const samples=data.samples;if(enrollmentSamples<ENROLLMENT_MAX_SAMPLES){const keep=Math.min(samples.length,ENROLLMENT_MAX_SAMPLES-enrollmentSamples);if(keep>0){enrollmentChunks.push(samples.subarray(0,keep).slice());enrollmentSamples+=keep}}asrWorker.postMessage({type:"audio",samples},[samples.buffer]);};
 sourceNode.connect(workletNode);
 // Keep the processing graph alive without sending microphone audio to speakers.
 const silent=audioContext.createGain();silent.gain.value=0;
 workletNode.connect(silent);silent.connect(audioContext.destination);
}
function waitForAsrFlush(){
 if(!asrReady||!asrWorker)return Promise.resolve();
 const worker=asrWorker;
 return new Promise((resolve,reject)=>{
  let timeout=0;
  const finish=error=>{
   if(pendingAsrFlush!==pending)return;
   clearTimeout(timeout);pendingAsrFlush=null;
   if(error)reject(error);else resolve();
  };
  const pending={worker,resolve:()=>finish(),reject:error=>finish(error)};
  pendingAsrFlush=pending;
  timeout=setTimeout(()=>finish(new Error("ASR最終認識の応答がタイムアウトしました")),15000);
  try{worker.postMessage({type:"flush"})}catch(error){finish(error)}
 });
}
async function stopLivePcm(){
 try{workletNode?.port.close();workletNode?.disconnect();sourceNode?.disconnect();if(audioContext&&audioContext.state!=="closed")await audioContext.close()}catch(e){console.warn(e)}
 workletNode=null;sourceNode=null;audioContext=null;
 if(asrReady)await waitForAsrFlush();
}
$("#audioInputModeSetting").addEventListener("change",event=>{if(recorder?.state==="recording"){event.target.value=audioInputMode;status("録音中は入力方式を変更できません");return}audioInputMode=event.target.value;settings.audioInputMode=audioInputMode;persistSettings();status(audioInputMode==="system"?"入力方式: ブラウザタブ・画面/システム音声":"入力方式: マイク")});

recordBtn.addEventListener("click",async()=>{
 if(recordingFinalizing){status("録音データを確定しています…");return}
 if(recorder?.state==="recording"){stopBtn.click();return}
 if(!window.MediaRecorder||!window.VnnAudioSources){status("このブラウザでは音声入力に対応していません");return}
 recordBtn.disabled=true;recordBtn.textContent="…";
 if(!asrReady&&!hasConfirmedModelSetup()&&!confirm("初回は日本語ASR・VAD・話者識別モデルをダウンロードして端末に保存します。完了後はオフラインで利用できます。続行しますか？")){
  recordBtn.disabled=false;recordBtn.textContent="●";return
 }
 status(hasConfirmedModelSetup()?"保存済みモデルを確認しています…":"ASRと日本語モデルを準備しています…",true);
 try{
  activeAudioSource=window.VnnAudioSources.create(audioInputMode);
  activeAudioSource.onEnded=()=>{
   if(recorder?.state==="recording")stopBtn.click();
   else status("音声入力が終了しました");
  };
  // Invoke both browser capture and AudioContext resume synchronously from
  // the user gesture before awaiting either permission/policy-gated promise.
  audioContext=new AudioContext({latencyHint:"interactive"});
  const [capturedStream]=await Promise.all([activeAudioSource.start(),audioContext.resume()]);
  mediaStream=capturedStream;
  if(!mediaStream?.getAudioTracks?.().length)throw new Error("音声トラックを取得できませんでした");
  if(navigator.storage?.persist){navigator.storage.persist().then(persisted=>console.info("Persistent storage granted:",persisted)).catch(error=>console.warn("Persistent storage request failed",error))}
  await ensureAsr();
  await startLivePcm(mediaStream);
  resetTranscriptPlaybackSegments();discardPlaybackAudio();
  chunks=[];enrollmentChunks=[];enrollmentSamples=0;
  const sessionRecorder=new MediaRecorder(mediaStream);
  recorder=sessionRecorder;
  sessionRecorder.ondataavailable=e=>{if(settings.saveAudio&&e.data.size)chunks.push(e.data)};
  sessionRecorder.onstop=async()=>{
   recordingFinalizing=true;
   const completedChunks=chunks;chunks=[];
   const completedBlob=settings.saveAudio&&completedChunks.length?new Blob(completedChunks,{type:sessionRecorder.mimeType||"audio/webm"}):null;
   audioBlob=completedBlob;
   try{
    if(completedBlob){
     try{await saveAudioLocally(completedBlob)}catch(error){console.warn("Audio persistence failed",error);status("録音音声を端末に保存できませんでした")}
     attachAudioBlob(completedBlob);audioEl.currentTime=0;
    }else{
     await clearAudioLocally();discardPlaybackAudio();
    }
   }catch(error){console.error("Recording finalization failed",error);status("録音データの確定に失敗しました")}
   finally{
    try{await activeAudioSource?.stop()}catch(error){console.warn("Audio source cleanup failed",error)}
    activeAudioSource=null;mediaStream=null;
    if(recorder===sessionRecorder)recorder=null;
    recordingFinalizing=false;
    status("録音・認識を終了しました");recordBtn.textContent="●";recordBtn.disabled=false;stopBtn.disabled=true;
   }
  };
  sessionRecorder.start(500);startedAt=Date.now();setTimer();timerId=setInterval(setTimer,1000);recordBtn.textContent="■";recordBtn.disabled=false;stopBtn.disabled=false;
  status(audioInputMode==="system"?"共有音声・日本語認識中…":"録音・日本語認識中…",true);
 }catch(err){
  const message=err.name==="NotAllowedError"?(audioInputMode==="system"?"画面・音声共有が許可されていません":"マイクの使用が許可されていません"):err.message||"認識を開始できません";
  status("開始エラー: "+message);console.error(err);
  try{await activeAudioSource?.stop()}catch(cleanupError){console.warn(cleanupError)}
  activeAudioSource=null;mediaStream=null;recordBtn.textContent="●";recordBtn.disabled=false;stopBtn.disabled=true;
  try{if(audioContext&&audioContext.state!=="closed")await audioContext.close()}catch{}audioContext=null;
 }
});
stopBtn.addEventListener("click",async()=>{
 if(recorder?.state==="recording"){
  stopBtn.disabled=true;
  recordingFinalizing=true;recordBtn.textContent="…";recordBtn.disabled=true;
  try{await stopLivePcm()}catch(error){console.error("ASR finalization failed",error);status("最終認識の確定に失敗しました。次回録音時に再初期化します");asrWorker?.terminate();asrWorker=null;asrReady=false}
  const sessionRecorder=recorder;
  if(sessionRecorder?.state==="recording")sessionRecorder.stop();
  clearInterval(timerId);
 }
});
$("#openAudioFromSettings").addEventListener("click",()=>$("#audioFileInput").click());
$("#audioFileInput").addEventListener("change",async event=>{const file=event.target.files?.[0];event.target.value="";if(!file)return;if(recorder?.state==="recording"||recordingFinalizing){status("録音の終了処理が完了してから音声ファイルを開いてください");return}if(!file.type.startsWith("audio/")&&!/\.(mp3|m4a|aac|wav|flac|ogg|opus|webm|mp4)$/i.test(file.name)){status("対応する音声ファイルを選択してください");return}try{resetTranscriptPlaybackSegments();attachAudioBlob(file);if(settings.saveAudio)await saveAudioLocally(file);status("音声を準備しました。読み込みながらシークできます")}catch(error){console.error("Local audio open failed",error);status("音声ファイルを開けませんでした")}});
$("#downloadAudioBtn").addEventListener("click",()=>{if(!audioBlob)return;const a=document.createElement("a");a.href=audioUrl;a.download="voice-memo-"+new Date().toISOString().replace(/[:.]/g,"-")+".webm";a.click()});

$("#exportBtn").addEventListener("click",()=>{const blob=new Blob([textArea.value],{type:"text/plain;charset=utf-8"});const a=document.createElement("a");a.href=URL.createObjectURL(blob);a.download="transcription.txt";a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000)});
function loadHistory(){let list=[];try{list=JSON.parse(localStorage.getItem("voiceMemoHistory")||"[]")}catch{};historyEl.innerHTML="";if(!list.length){historyEl.innerHTML='<p class="hint">保存した履歴はここに表示されます。</p>';return}list.slice(0,30).forEach(item=>{const row=document.createElement("div");row.className="history-item";const label=document.createElement("span");label.textContent=item.date;const open=document.createElement("button");open.textContent="開く";open.onclick=()=>{const value=normalizeTranscriptText(item.text);if(transcriptTypingTimer)clearTimeout(transcriptTypingTimer);transcriptTypingTimer=0;transcriptQueue.length=0;resetTranscriptPlaybackSegments();transcriptLogicalLength=value.length;textArea.value=value;fitTranscriptArea();persistTranscript()};row.append(label,open);historyEl.append(row)})}
$("#saveBtn").addEventListener("click",()=>{const value=textArea.value.trim();if(!value){status("保存するテキストがありません");return}let list=[];try{list=JSON.parse(localStorage.getItem("voiceMemoHistory")||"[]")}catch{};list.unshift({date:new Date().toLocaleString("ja-JP"),text:value});localStorage.setItem("voiceMemoHistory",JSON.stringify(list.slice(0,30)));loadHistory();status("履歴に保存しました")});
$("#clearBtn").addEventListener("click",()=>{if(!confirm("文字起こしテキストと録音データをクリアしますか？"))return;if(transcriptTypingTimer)clearTimeout(transcriptTypingTimer);transcriptTypingTimer=0;transcriptQueue.length=0;transcriptLogicalLength=0;textArea.value="";fitTranscriptArea();persistTranscript();resetTranscriptPlaybackSegments();discardPlaybackAudio();clearAudioLocally();timerEl.textContent="00:00";status("待機中")});
loadHistory();
restoreSavedAudio();
$("#connection").textContent=navigator.onLine?"オンライン":"オフライン";
addEventListener("online",()=>$("#connection").textContent="オンライン");addEventListener("offline",()=>$("#connection").textContent="オフライン");
window.addEventListener("beforeinstallprompt",event=>{event.preventDefault();deferredInstallPrompt=event;installBtn.hidden=false});
installBtn.addEventListener("click",async()=>{if(!deferredInstallPrompt)return;deferredInstallPrompt.prompt();await deferredInstallPrompt.userChoice;deferredInstallPrompt=null;installBtn.hidden=true});
window.addEventListener("appinstalled",()=>{deferredInstallPrompt=null;installBtn.hidden=true;status("アプリをインストールしました")});
if("serviceWorker" in navigator&&location.protocol!=="file:"){navigator.serviceWorker.register("./sw.js",{updateViaCache:"none"}).then(registration=>registration.update().catch(error=>console.info("Service Worker update check deferred",error))).catch(error=>{console.warn("Service Worker registration failed",error);status("オフライン機能の初期化に失敗しました")})}

$("#settingsBtn").addEventListener("click",openSettings);$("#settingsClose").addEventListener("click",closeSettings);$("#settingsPanel").addEventListener("click",e=>{if(e.target.id==="settingsPanel")closeSettings()});
$("#saveAudioSetting").addEventListener("change",e=>{settings.saveAudio=e.target.checked;persistSettings();if(!settings.saveAudio){discardPlaybackAudio();clearAudioLocally()}});
$("#timestampSetting").addEventListener("change",e=>{settings.timestamps=e.target.checked;persistSettings()});
$("#speakerDisplaySetting").addEventListener("change",e=>{settings.speakerDisplay=e.target.checked;persistSettings()});
$("#insertPositionSetting").addEventListener("change",e=>{settings.insertPosition=e.target.value;persistSettings();status(settings.insertPosition==="top"?"新しい文を上に追加します":"新しい文を下に追加します")});
$("#transcriptModeSetting").addEventListener("change",e=>{settings.transcriptMode=e.target.value;persistSettings();applyTranscriptMode()});
["vadSensitivity","minSilence","maxPaths"].forEach(id=>$("#"+id).addEventListener("change",e=>{settings[id]=e.target.value;settingsDirty=true;persistSettings();status("認識パラメータは次回の録音開始時にエンジンを再初期化して適用します")}));
let playbackRequestId=0,chunkPlaybackEnd=null,playbackFocusedSegmentKey="",playbackFrame=0;
const playToggle=$("#playToggle"),modeToggle=$("#modeToggle");
function applyTranscriptMode(){const view=(settings.transcriptMode||"view")==="view";textArea.readOnly=view;modeToggle.textContent=view?"編":"閲";modeToggle.setAttribute("aria-label",view?"編集モードに切替":"閲覧モードに切替");modeToggle.title=view?"編集モード":"閲覧モード";document.body.classList.toggle("transcript-view-mode",view)}
modeToggle.addEventListener("click",()=>{settings.transcriptMode=(settings.transcriptMode||"view")==="view"?"edit":"view";persistSettings();applyTranscriptMode()});
applyTranscriptMode();
function isPlayableSegment(segment){
 const textStart=Number(segment?.start),textEnd=Number(segment?.end),start=Number(segment?.t0),end=Number(segment?.t1);
 return Number.isFinite(textStart)&&Number.isFinite(textEnd)&&textEnd>textStart&&Number.isFinite(start)&&Number.isFinite(end)&&start>=0&&end>start;
}
function updatePlaybackCursor(){playToggle.textContent=audioEl.paused?"▶":"Ⅱ";playToggle.setAttribute("aria-label",audioEl.paused?"再生":"一時停止")}
function stopChunkPlayback(){
 playbackRequestId++;chunkPlaybackEnd=null;playbackFocusedSegmentKey="";
 if(!audioEl.paused)audioEl.pause();
 updatePlaybackCursor();
}
function updatePlaybackAvailability(){
 // The transport control belongs to the audio asset, not to transcript metadata.
 // Segment metadata only enables caret-based playback; it must not hide the control.
 const hasAudio=!!audioBlob;
 const hasSegments=transcriptSegments.some(isPlayableSegment);
 playToggle.hidden=!hasAudio;
 $(".transcript").classList.toggle("has-playback",hasAudio&&hasSegments);
}
function resetTranscriptPlaybackSegments(){
 stopChunkPlayback();transcriptSegments=[];
 try{localStorage.setItem("vnnTranscriptSegments","[]")}catch(error){console.warn("Transcript segment cleanup failed",error)}
 updatePlaybackAvailability();
}
function discardPlaybackAudio(){
 stopChunkPlayback();audioBlob=null;
 audioEl.removeAttribute("src");audioEl.load();cleanUrl();audioEl.classList.add("hide");
 $("#downloadAudioBtn").disabled=true;updatePlaybackAvailability();
}
function findTranscriptSegmentAtCaret(){
 const caret=textArea.selectionStart??0,valid=transcriptSegments.filter(isPlayableSegment);
 if(!valid.length||caret<Number(valid[0].start))return null;
 let nearest=null,nearestDistance=Infinity;
 for(const segment of valid){
  const start=Number(segment.start),end=Number(segment.end);
  if(caret>=start&&caret<=end)return segment;
  const distance=caret<start?start-caret:caret-end;
  if(distance<nearestDistance){nearest=segment;nearestDistance=distance}
 }
 return nearest;
}
function segmentPlaybackKey(segment){return [segment.t0,segment.t1,segment.start,segment.end].join(":")}
function finishChunkPlaybackIfNeeded(){
 if(chunkPlaybackEnd==null||audioEl.currentTime<chunkPlaybackEnd-0.025)return false;
 chunkPlaybackEnd=null;playbackFocusedSegmentKey="";audioEl.pause();updatePlaybackCursor();return true;
}
function animatePlaybackCursor(){
 finishChunkPlaybackIfNeeded();updatePlaybackCursor();
 if(!audioEl.paused&&!audioEl.ended)playbackFrame=requestAnimationFrame(animatePlaybackCursor);else playbackFrame=0;
}
async function playCaretChunk(){
 const requestId=++playbackRequestId,segment=audioBlob?findTranscriptSegmentAtCaret():null;
 if(!segment){
  chunkPlaybackEnd=null;playbackFocusedSegmentKey="";
  if(!audioEl.paused)audioEl.pause();
  updatePlaybackCursor();return;
 }
 const start=Number(segment.t0),end=Number(segment.t1),key=segmentPlaybackKey(segment);
 if(key===playbackFocusedSegmentKey&&!audioEl.paused)return;
 playbackFocusedSegmentKey=key;chunkPlaybackEnd=end;
 try{
  if(requestId!==playbackRequestId)return;
  if(!audioEl.paused)audioEl.pause();
  if(Math.abs(audioEl.currentTime-start)>0.03)audioEl.currentTime=start;
  await audioEl.play();
  if(requestId!==playbackRequestId)return;
 }catch(error){
  if(requestId!==playbackRequestId)return;
  chunkPlaybackEnd=null;playbackFocusedSegmentKey="";
  const hint=error.name==="NotAllowedError"?"再生ボタンをタップして音声再生を許可してください":(error.message||"再生エラー");
  status("チャンクを再生できません: "+hint);console.error("Chunk playback failed",error);updatePlaybackCursor();
 }
}
async function togglePlayback(){
 if(!audioBlob){status("再生できる録音音声がありません");return}
 if(!audioEl.paused){stopChunkPlayback();return}
 const hasSegments=transcriptSegments.some(isPlayableSegment);
 if(hasSegments){playbackFocusedSegmentKey="";void playCaretChunk();return}
 // Audio can be restored independently from transcript timing metadata.
 // Keep playback usable instead of exposing a dead/hidden transport button.
 const requestId=++playbackRequestId;
 chunkPlaybackEnd=null;playbackFocusedSegmentKey="";
 try{
  if(audioEl.ended||audioEl.currentTime>=audioEl.duration)audioEl.currentTime=0;
  await audioEl.play();
  if(requestId!==playbackRequestId)return;
  updatePlaybackCursor();
 }catch(error){
  if(requestId!==playbackRequestId)return;
  const hint=error.name==="NotAllowedError"?"再生ボタンをもう一度タップして音声再生を許可してください":(error.message||"再生エラー");
  status("音声を再生できません: "+hint);console.error("Audio playback failed",error);updatePlaybackCursor();
 }
}
playToggle.addEventListener("click",event=>{event.preventDefault();togglePlayback()});
audioEl.addEventListener("timeupdate",()=>{finishChunkPlaybackIfNeeded();updatePlaybackCursor()});
audioEl.addEventListener("play",()=>{updatePlaybackCursor();if(!playbackFrame)playbackFrame=requestAnimationFrame(animatePlaybackCursor)});
audioEl.addEventListener("pause",()=>{updatePlaybackCursor();if(playbackFrame)cancelAnimationFrame(playbackFrame);playbackFrame=0});
audioEl.addEventListener("ended",()=>{chunkPlaybackEnd=null;playbackFocusedSegmentKey="";updatePlaybackCursor()});
audioEl.addEventListener("error",()=>{if(audioBlob){chunkPlaybackEnd=null;playbackFocusedSegmentKey="";status("音声ファイルを読み込めませんでした");updatePlaybackCursor()}});
function queueCaretPlayback(){if(audioEl.paused)return;void playCaretChunk()}
document.addEventListener("selectionchange",()=>{if(document.activeElement===textArea)queueCaretPlayback()});
textArea.addEventListener("keyup",queueCaretPlayback);
textArea.addEventListener("click",queueCaretPlayback);
textArea.addEventListener("input",()=>{if(!internalTranscriptUpdate){if(transcriptTypingTimer)clearTimeout(transcriptTypingTimer);transcriptTypingTimer=0;transcriptQueue.length=0;transcriptLogicalLength=textArea.value.length;resetTranscriptPlaybackSegments()}fitTranscriptArea();persistTranscript()});
$("#dictionaryAdd").addEventListener("click",()=>{const value=$("#dictionaryInput").value.trim();if(!value)return;if(!settings.dictionary.includes(value))settings.dictionary.push(value);$("#dictionaryInput").value="";persistSettings();renderSettingsListsOnce()});
$("#dictionaryInput").addEventListener("keydown",e=>{if(e.key==="Enter")$("#dictionaryAdd").click()});
function renderSpeakerProfiles(){const root=$("#speakerList");if(!root)return;root.innerHTML="";const select=$("#speakerAssignSelect");if(select){select.innerHTML="";const first=document.createElement("option");first.value="";first.textContent="割当先を選択";select.append(first)}speakerProfiles.forEach(p=>{const row=document.createElement("div"),label=document.createElement("span"),rename=document.createElement("button"),remove=document.createElement("button");row.className="list-item";label.textContent=p.name+" ("+p.id+") · "+p.samples+" サンプル";if(select){const option=document.createElement("option");option.value=p.id;option.textContent=p.name+" ("+p.id+")";select.append(option)}rename.textContent="名称変更";rename.onclick=()=>{const n=prompt("新しい話者名",p.name);if(n&&n.trim())asrWorker?.postMessage({type:"speaker-rename",id:p.id,name:n.trim()})};remove.textContent="削除";remove.onclick=()=>{if(confirm(p.name+" の声紋を削除しますか？"))asrWorker?.postMessage({type:"speaker-delete",id:p.id})};row.append(label,rename,remove);root.append(row)})}
$("#speakerAdd").addEventListener("click",()=>{const name=$("#speakerInput").value.trim();if(!name)return;if(!asrReady||enrollmentSamples<8000){status("対象者が単独で話している状態で2秒以上録音してから登録してください");return}const samples=new Float32Array(enrollmentSamples);let offset=0;for(const part of enrollmentChunks){samples.set(part,offset);offset+=part.length}const id="person-"+Date.now();asrWorker.postMessage({type:"speaker-enroll",id,name,samples},[samples.buffer]);$("#speakerInput").value="";status("声紋を登録しています…")});
$("#speakerInput").addEventListener("keydown",e=>{if(e.key==="Enter")$("#speakerAdd").click()});
$("#speakerSave").addEventListener("click",()=>asrWorker?.postMessage({type:"speaker-save"}));
$("#speakerRelabel").addEventListener("click",()=>asrWorker?.postMessage({type:"speaker-relabel"}));
$("#speakerAssignBtn").addEventListener("click",()=>{const id=$("#speakerAssignSelect").value;const {start,end}=selectedTranscriptRange;if(!id){status("割当先の話者を選択してください");return}if(start===end){status("閲覧画面で対象の発話テキストを範囲選択してください");return}const targets=transcriptSegments.filter(x=>start<x.end&&end>x.start&&isPlayableSegment(x));if(!targets.length){status("選択範囲に対応する発話区間がありません");return}const profile=speakerProfiles.find(x=>x.id===id);for(const seg of targets)asrWorker?.postMessage({type:"speaker-label",t0:seg.t0,t1:seg.t1,id,name:profile?.name||""});status(targets.length+"件の発話に話者を割り当てています…");closeSettings()});
$("#speakerInput").addEventListener("keydown",e=>{if(e.key==="Enter")$("#speakerAdd").click()});
$("#shareBtn").addEventListener("click",async()=>{
 const transcript=textArea.value.trim(),files=[];
 if(audioBlob&&settings.saveAudio&&window.File)files.push(new File([audioBlob],"recording.webm",{type:audioBlob.type||"audio/webm"}));
 if(!transcript&&!files.length){status("共有する内容がありません");return}
 const shareTitle="文字起こしアプリ v"+appVersion.textContent;
 try{
  if(typeof navigator.share==="function"){
   const base={title:shareTitle,text:transcript||undefined};
   if(files.length&&(typeof navigator.canShare!=="function"||navigator.canShare({files}))){
    try{await navigator.share({...base,files});status("共有しました");return}
    catch(error){if(error.name==="AbortError")return;console.warn("File share failed; retrying text-only share",error)}
   }
   if(transcript){await navigator.share(base);status("テキストを共有しました");return}
  }
  if(transcript&&navigator.clipboard&&typeof navigator.clipboard.writeText==="function"){await navigator.clipboard.writeText(transcript);status("テキストをコピーしました");return}
  if(transcript){const blob=new Blob([transcript],{type:"text/plain;charset=utf-8"}),url=URL.createObjectURL(blob),link=document.createElement("a");link.href=url;link.download="transcription.txt";link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);status("共有機能が使えないためテキストを保存しました");return}
  if(files.length){const url=URL.createObjectURL(audioBlob),link=document.createElement("a");link.href=url;link.download="recording.webm";link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);status("共有機能が使えないため音声を保存しました")}
 }catch(error){if(error.name!=="AbortError"){console.error("Share failed",error);status("共有できませんでした: "+(error.message||"共有エラー"))}}
});
