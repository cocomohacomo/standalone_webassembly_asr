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
const settingsDefaults={audioInputMode:"mic",saveAudio:true,timestamps:false,speakerDisplay:false,insertPosition:"time",speakerCount:2,transcriptMode:"view",playbackMode:false,vadSensitivity:"0.25",minSilence:"0.5",maxPaths:"8",dictionary:[],speakers:[]};
let settings={...settingsDefaults};
try{settings={...settingsDefaults,...JSON.parse(localStorage.getItem("vnnSettings")||"{}")}}catch{}settings.dictionary=(Array.isArray(settings.dictionary)?settings.dictionary:[]).map(item=>typeof item==="string"?{word:item,reading:"",variants:[]}:({word:String(item?.word||""),reading:String(item?.reading||""),variants:Array.isArray(item?.variants)?item.variants.map(String):[]})).filter(item=>item.word);
let settingsDirty=false;
function persistSettings(){localStorage.setItem("vnnSettings",JSON.stringify(settings))}
function bindStepper(inputId,minusId,plusId,min,max,key){
 const input=$("#"+inputId),minus=$("#"+minusId),plus=$("#"+plusId);
 if(!input||!minus||!plus){console.error("Settings stepper wiring failed", {inputId,minusId,plusId});return}
 const read=()=>{const value=Number(input.value);return Number.isFinite(value)?Math.floor(value):min};
 const commit=(notify=false)=>{
  const value=Math.max(min,Math.min(max,read()));
  input.value=String(value);
  settings[key]=key==="speakerCount"?value:String(value);
  persistSettings();
  if(notify&&key==="maxPaths"){settingsDirty=true;status("認識候補数は次回の認識開始時に適用されます")}
  minus.disabled=value<=min;
  plus.disabled=value>=max;
  return value;
 };
 input.addEventListener("change",()=>commit(true));
 input.addEventListener("input",()=>{const value=read();if(Number.isFinite(value)){settings[key]=key==="speakerCount"?Math.max(min,Math.min(max,value)):String(Math.max(min,Math.min(max,value))) }});
 const step=delta=>event=>{
  event.preventDefault();
  event.stopPropagation();
  const value=Math.max(min,Math.min(max,read()+delta));
  input.value=String(value);
  commit(true);
 };
 minus.addEventListener("click",step(-1));
 plus.addEventListener("click",step(1));
 commit();
}
bindStepper("speakerCountSetting","speakerCountMinus","speakerCountPlus",1,20,"speakerCount");
bindStepper("maxPaths","maxPathsMinus","maxPathsPlus",1,64,"maxPaths");
function formatDictionaryEntry(item){return String(item.word||"")+":"+(item.reading||"")+((item.variants||[]).length?","+[...new Set(item.variants)].join("/"):"")}
function markDictionaryChanged(){settingsDirty=true;status("辞書の変更は次回の認識開始時に適用されます")}
function parseDictionaryLine(line,{allowEmptyReading=false}={}){
 const source=String(line||"").trim();
 if(!source)return {error:"空の行です"};
 let word="",reading="",variants=[];
 if(source.includes(":")){
  const colon=source.indexOf(":"),tail=source.slice(colon+1),comma=tail.indexOf(",");
  word=source.slice(0,colon).trim();
  reading=(comma<0?tail:tail.slice(0,comma)).trim();
  variants=comma<0?[]:tail.slice(comma+1).split(/[\/、，]/).map(value=>value.trim()).filter(Boolean);
 }else{
  const fields=source.split(/[\s\u3000]+/).filter(Boolean);
  if(fields.length<2)return {error:"用語と読みを入力してください"};
  [word,reading]=fields;
  variants=fields.slice(2).join(" ").split(/[\/、,，]/).map(value=>value.trim()).filter(Boolean);
 }
 if(!word||(!reading&&!allowEmptyReading))return {error:"用語と読みは必須です（用語:読み）"};
 if(/[\r\n:,，/]/.test(word)||/[\r\n,，/]/.test(reading))return {error:"用語・読みの中に区切り記号は使用できません"};
 return {item:{word,reading,variants:[...new Set(variants.filter(value=>value!==word&&value!==reading))]}};
}
function normalizeDictionaryInput(input){
 return String(input||"").split(/\r?\n/).map(line=>{
  if(!line.trim())return "";
  const parsed=parseDictionaryLine(line);
  return parsed.error?line:formatDictionaryEntry(parsed.item);
 }).join("\n");
}
function renderSettingsListsOnce(){
 const root=$("#dictionaryList");if(!root)return;root.innerHTML="";
 settings.dictionary.forEach((item,i)=>{
  const row=document.createElement("div");row.className="list-item dictionary-item";
  const details=document.createElement("div");details.className="dictionary-details";
  const title=document.createElement("strong");title.textContent=item.word;
  const reading=document.createElement("small");reading.textContent="読み："+(item.reading||"未登録");
  const variants=document.createElement("small");variants.textContent="揺らぎ："+(item.variants.length?item.variants.join("、"):"未登録");
  details.append(title,reading,variants);
  const actions=document.createElement("div");actions.className="dictionary-actions";
  const edit=document.createElement("button");edit.type="button";edit.textContent="編集";
  edit.onclick=()=>{
   if(row.querySelector(".dictionary-edit"))return;
   const editor=document.createElement("textarea");editor.className="dictionary-edit";editor.rows=2;editor.value=formatDictionaryEntry(item);editor.setAttribute("aria-label",item.word+"の辞書エントリを編集");
   const save=document.createElement("button");save.type="button";save.textContent="保存";
   const cancel=document.createElement("button");cancel.type="button";cancel.textContent="取消";
   const editorWrap=document.createElement("div");editorWrap.className="dictionary-editor";
   save.onclick=()=>{const parsed=parseDictionaryLine(editor.value,{allowEmptyReading:true});if(parsed.error){editor.setCustomValidity(parsed.error);editor.reportValidity();return}const duplicate=settings.dictionary.some((entry,index)=>index!==i&&entry.word===parsed.item.word);if(duplicate){editor.setCustomValidity("同じ単語が既に登録されています");editor.reportValidity();return}settings.dictionary[i]=parsed.item;persistSettings();markDictionaryChanged();renderSettingsListsOnce()};
   cancel.onclick=()=>editorWrap.remove();editorWrap.append(editor,save,cancel);row.append(editorWrap);
  };
  const remove=document.createElement("button");remove.type="button";remove.textContent="削除";remove.onclick=()=>{if(!confirm("「"+item.word+"」を辞書から削除しますか？"))return;settings.dictionary.splice(i,1);persistSettings();markDictionaryChanged();renderSettingsListsOnce()};
  actions.append(edit,remove);row.append(details,actions);root.append(row);
 });
 const speakerRoot=$("#speakerList");if(speakerRoot){speakerRoot.innerHTML="";settings.speakers.forEach((name,i)=>{const row=document.createElement("div"),label=document.createElement("span"),remove=document.createElement("button");row.className="list-item";label.textContent="話者"+(i+1)+" (ID "+i+"): "+name;remove.textContent="削除";remove.onclick=()=>{if(!confirm(name+" を削除しますか？"))return;settings.speakers.splice(i,1);persistSettings();renderSettingsListsOnce()};row.append(label,remove);speakerRoot.append(row)})}
}
let selectedTranscriptRange={start:0,end:0};
let activeSettingsCategory="top";
let settingsTopScrollPosition=0;
const settingsCategoryScrollPositions={audio:0,transcription:0,recognition:0,dictionary:0,speakers:0};
function showSettingsCategory(category){
 const sheet=$("#settingsSheet");
 if(activeSettingsCategory==="top")settingsTopScrollPosition=sheet.scrollTop;
 else if(settingsCategoryScrollPositions[activeSettingsCategory]!==undefined)settingsCategoryScrollPositions[activeSettingsCategory]=sheet.scrollTop;
 activeSettingsCategory=category;
 const top=category==="top";
 $("#settingsTopView").hidden=!top;
 document.querySelectorAll("[data-settings-view]").forEach(view=>{view.hidden=view.dataset.settingsView!==category});
 $("#settingsBack").hidden=top;
 $("#settingsTitle").textContent=top?"設定":({audio:"音声入力",transcription:"文字起こし",recognition:"認識設定",dictionary:"辞書管理",speakers:"話者管理"}[category]||"設定");
 sheet.scrollTop=top?settingsTopScrollPosition:(settingsCategoryScrollPositions[category]||0);
}
function openSettings(){
 selectedTranscriptRange={start:textArea.selectionStart??0,end:textArea.selectionEnd??0};
 $("#audioInputModeSetting").value=settings.audioInputMode||"mic";
 $("#insertPositionSetting").value=settings.insertPosition||"time";
 $("#transcriptModeSetting").value=settings.transcriptMode||"view";
 $("#saveAudioSetting").checked=!!settings.saveAudio;
 $("#timestampSetting").checked=!!settings.timestamps;
 $("#speakerDisplaySetting").checked=!!settings.speakerDisplay;
 $("#vadSensitivity").value=settings.vadSensitivity||"0.25";
 $("#minSilence").value=settings.minSilence||"0.5";
 $("#speakerCountSetting").value=String(Math.max(1,Math.min(20,Math.floor(Number(settings.speakerCount)||2))));
 $("#maxPaths").value=String(Math.max(1,Math.min(64,Math.floor(Number(settings.maxPaths)||8))));
 renderSettingsListsOnce();renderSpeakerProfiles();
 $("#settingsPanel").classList.add("open");showSettingsCategory("top");
}
function closeSettings(){$("#settingsPanel").classList.remove("open")}
$("#settingsBack").addEventListener("click",()=>showSettingsCategory("top"));
document.querySelectorAll("[data-settings-category]").forEach(button=>button.addEventListener("click",()=>showSettingsCategory(button.dataset.settingsCategory)));
let recorder=null,chunks=[],audioBlob=null,audioUrl=null,videoFile=null,fileAudioUrl=null,startedAt=0,timerId=null,deferredInstallPrompt=null,recordingFinalizing=false,recordingFinalizationPromise=null,resolveRecordingFinalization=null,fileTranscriptionRunning=false;
let activeAudioSource=null,audioInputMode=settings.audioInputMode||"mic";
let transcriptSegments=[],internalTranscriptUpdate=false;let transcriptLogicalLength=0;const transcriptQueue=[];let transcriptTypingTimer=0;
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

let asrWorker=null,audioContext=null,mediaStream=null,sourceNode=null,workletNode=null,asrReady=false,asrStarting=null,pendingAsrFlush=null,pcmWorkletModulePromise=null,videoSourceNode=null,pendingPcmFlush=null,silentNode=null,asrOperationError=null,activePcmMediaElement=null;let nextAudioBatchId=1;const offlinePcmTransport=new window.VnnFilePipeline.PcmAckTransport();const filePcmTimeline=new window.VnnFilePipeline.MediaTimeline();let filePcmSampleCursor=0,filePcmTimelineActive=false,fileMediaClockTimer=0,activeFileJob=null;
const MODEL_READY_KEY="vnnAsrModelReady",MODEL_READY_VALUE="13b4597";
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
 {url:"./models/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx",fallbackUrl:"https://huggingface.co/csukuangfj/speaker-embedding-models/resolve/8be2a75c9ed7a590538b268e46fbb65e1aa9d208/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx",path:"3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx",sha256:"f682b514c05d947ee3fa91cd6ec6c5c7543479a128373fa29b1faedccd21fd11"},
 {url:"./models/campplus_split/campplus_trunk.onnx",path:"campplus_split/campplus_trunk.onnx",optional:true},
 {url:"./models/campplus_split/campplus_head.onnx",path:"campplus_split/campplus_head.onnx",optional:true}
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
 const mode=settings.insertPosition||"time",hasText=transcriptLogicalLength>0,t0=Number(event.t0)||0;
 let insertionPosition=transcriptLogicalLength,content="",labelStart=0;
 if(mode==="time"){
  if(transcriptQueue.length)flushTranscriptPersistence();
  const next=transcriptSegments.filter(s=>Number.isFinite(s.t0)&&s.t0>t0).sort((a,b)=>a.t0-b.t0)[0];
  insertionPosition=next?next.labelStart:transcriptLogicalLength;
  const prefix=insertionPosition===transcriptLogicalLength&&insertionPosition>0?"\n":"",suffix=insertionPosition<transcriptLogicalLength?"\n":"";
  content=prefix+stamp+speakerLabel+recognizedText+suffix;labelStart=insertionPosition+prefix.length;
  for(const segment of transcriptSegments)if(segment.labelStart>=insertionPosition){segment.start+=content.length;segment.end+=content.length;segment.labelStart+=content.length;segment.labelEnd+=content.length}
 }else{
  const top=mode==="top";
  content=top?stamp+speakerLabel+recognizedText+(hasText?"\n":""):(hasText?"\n":"")+stamp+speakerLabel+recognizedText;
  insertionPosition=top?0:transcriptLogicalLength;
  if(top&&hasText)for(const segment of transcriptSegments){segment.start+=content.length;segment.end+=content.length;segment.labelStart+=content.length;segment.labelEnd+=content.length}
  labelStart=top?stamp.length:insertionPosition+(hasText?1:0)+stamp.length;
 }
 const start=labelStart+speakerLabel.length;
 transcriptSegments.push({t0,t1:Number(event.t1)||0,start,end:start+recognizedText.length,labelStart,labelEnd:start,speaker:String(event.speaker??"").trim(),speakerName:event.speakerStatus==="identified"?String(event.speakerName||""):""});
 transcriptSegments.sort((a,b)=>a.start-b.start);transcriptLogicalLength+=content.length;
 transcriptQueue.push({text:content,position:insertionPosition});
 if(!transcriptTypingTimer)transcriptTypingTimer=setTimeout(typeNextTranscriptCharacter,0);
 updatePlaybackAvailability();
}
function setTimer(){timerEl.textContent=fmt(Date.now()-startedAt)}
function cleanUrl(){if(audioUrl){URL.revokeObjectURL(audioUrl);audioUrl=null}}
function attachAudioBlob(blob){if(!blob)return;stopChunkPlayback();audioBlob=blob;cleanUrl();audioUrl=URL.createObjectURL(blob);audioEl.preload="none";audioEl.src=audioUrl;audioEl.load();audioEl.classList.add("hide");$("#downloadAudioBtn").disabled=false;updatePlaybackAvailability()}
let speakerBackfillRunning=false;
let speakerBackfillRequestId=1;
function waitForMediaSeek(media,time){
 return new Promise((resolve,reject)=>{
  if(Math.abs(media.currentTime-time)<0.025){resolve();return}
  let timer=0;
  const cleanup=()=>{clearTimeout(timer);media.removeEventListener("seeked",onSeeked);media.removeEventListener("error",onError)};
  const onSeeked=()=>{cleanup();resolve()};
  const onError=()=>{cleanup();reject(new Error("音声区間へのシークに失敗しました"))};
  media.addEventListener("seeked",onSeeked,{once:true});media.addEventListener("error",onError,{once:true});
  timer=setTimeout(()=>{cleanup();reject(new Error("音声区間へのシークがタイムアウトしました"))},10000);
  try{media.currentTime=time}catch(error){cleanup();reject(error)}
 });
}
async function captureSpeakerSegmentPcm(media,source,segment){
 const start=Math.max(0,Number(segment.t0)-0.12),end=Math.min(media.duration,Number(segment.t1)+0.12);
 if(!(end>start))return null;
 media.pause();await waitForMediaSeek(media,start);
 let firstPcmStart=null,captureError=null;const parts=[];
 try{
  await connectLivePcmSource(source,samples=>{
   if(firstPcmStart===null)firstPcmStart=Math.max(0,media.currentTime-samples.length/16000);
   parts.push(samples);
  },media,error=>{captureError=error;try{media.pause()}catch(pauseError){console.warn("Stopping failed speaker PCM capture failed",pauseError)}});
  if(captureError)throw captureError;
  await new Promise((resolve,reject)=>{
   let settled=false;
   const cleanup=()=>{media.removeEventListener("timeupdate",checkEnd);media.removeEventListener("ended",onEnded);media.removeEventListener("error",onError);media.removeEventListener("pause",onPause)};
   const finish=error=>{if(settled)return;settled=true;cleanup();error?reject(error):resolve()};
   const checkEnd=()=>{if(captureError){finish(captureError);return}if(media.currentTime>=end-0.025){media.pause();finish()}};
   const onEnded=()=>captureError?finish(captureError):finish();
   const onError=()=>finish(new Error("話者再解析用音声のデコードに失敗しました"));
   const onPause=()=>{if(!settled){if(captureError)finish(captureError);else if(media.currentTime<end-0.08)finish(new Error("話者再解析用音声が途中で停止しました"))}};
   media.addEventListener("timeupdate",checkEnd);media.addEventListener("ended",onEnded);media.addEventListener("error",onError);media.addEventListener("pause",onPause);
   if(captureError){finish(captureError);return}
   media.play().then(checkEnd).catch(finish);
  });
 }finally{
  media.pause();
  await stopLivePcm({flushAsr:false});
 }
 const total=parts.reduce((sum,part)=>sum+part.length,0);
 if(!total)return null;
 const samples=new Float32Array(total);let offset=0;
 for(const part of parts){samples.set(part,offset);offset+=part.length}
 const captureStart=firstPcmStart??Math.max(0,media.currentTime-total/16000);
 return {samples,segment:{id:segment.id,t0:captureStart,t1:captureStart+total/16000}};
}
function requestSpeakerBackfillControl(type,expectedType,timeoutMs=30000,payload={}){
 const worker=asrWorker,requestId=speakerBackfillRequestId++;
 if(!worker||worker!==asrWorker)return Promise.reject(new Error("ASR Workerが停止しました"));
 return new Promise((resolve,reject)=>{
  let timeout=0;
  const cleanup=()=>{clearTimeout(timeout);worker.removeEventListener("message",listener);worker.removeEventListener("error",onError)};
  const listener=({data})=>{
   if(data.requestId!==requestId)return;
   if(data.type===expectedType){cleanup();resolve()}
   else if(data.type==="error"){cleanup();reject(new Error(data.message||"話者再解析に失敗しました"))}
  };
  const onError=event=>{cleanup();reject(new Error(event.message||"話者再解析Workerが停止しました"))};
  worker.addEventListener("message",listener);worker.addEventListener("error",onError);
  timeout=setTimeout(()=>{cleanup();reject(new Error("話者再解析がタイムアウトしました"))},timeoutMs);
  try{worker.postMessage({type,requestId,...payload})}catch(error){cleanup();reject(error)}
 });
}
function requestSpeakerBackfill(samples,segment){
 const worker=asrWorker,requestId=speakerBackfillRequestId++;
 if(!worker||worker!==asrWorker)return Promise.reject(new Error("ASR Workerが停止しました"));
 return new Promise((resolve,reject)=>{
  let timeout=0;
  const cleanup=()=>{clearTimeout(timeout);worker.removeEventListener("message",listener);worker.removeEventListener("error",onError)};
  const listener=({data})=>{
   if(data.requestId!==requestId)return;
   if(data.type==="speaker-backfill-result"){cleanup();resolve(data.results||[])}
   else if(data.type==="error"){cleanup();reject(new Error(data.message||"話者再解析に失敗しました"))}
  };
  const onError=event=>{cleanup();reject(new Error(event.message||"話者再解析Workerが停止しました"))};
  worker.addEventListener("message",listener);worker.addEventListener("error",onError);
  timeout=setTimeout(()=>{cleanup();reject(new Error("話者再解析がタイムアウトしました"))},30000);
  try{worker.postMessage({type:"speaker-backfill",requestId,samples,segments:[segment]},[samples.buffer])}
  catch(error){cleanup();reject(error)}
 });
}
function getSpeakerBackfillTargets(){
 return transcriptSegments.map((seg,index)=>({id:String(index),t0:Number(seg.t0),t1:Number(seg.t1)}))
  .filter(item=>!transcriptSegments[Number(item.id)]?.speaker&&Number.isFinite(item.t0)&&Number.isFinite(item.t1)&&item.t1>item.t0)
  .sort((a,b)=>a.t0-b.t0||a.t1-b.t1||Number(a.id)-Number(b.id));
}
async function reprocessMissingSpeakers(){
 if(speakerBackfillRunning||!audioBlob||!audioUrl||!transcriptSegments.length)return;
 if(activeAudioSource||recorder?.state==="recording"||recordingFinalizing||fileTranscriptionRunning||workletNode){status("録音・ファイル解析中は話者再解析を開始できません。処理終了後に設定を切り替えてください");return;}
 const targets=getSpeakerBackfillTargets();
 if(!targets.length)return;
 speakerBackfillRunning=true;
 const previousTranscriptReadOnly=textArea.readOnly,modeButton=$("#modeToggle"),previousModeDisabled=!!modeButton?.disabled;
 textArea.readOnly=true;if(modeButton)modeButton.disabled=true;
 let media=null,source=null,resumePromise=null;
 try{
  if(!audioContext||audioContext.state==="closed")audioContext=new AudioContext({latencyHint:"interactive"});
  resumePromise=audioContext.resume();
  await ensureAsr();await resumePromise;
  media=new Audio();media.preload="auto";media.src=audioUrl;
  if(media.readyState<1)await new Promise((resolve,reject)=>{
   const timer=setTimeout(()=>{cleanup();reject(new Error("保存音声の準備がタイムアウトしました"))},15000);
   const cleanup=()=>{clearTimeout(timer);media.removeEventListener("loadedmetadata",onReady);media.removeEventListener("error",onError)};
   const onReady=()=>{cleanup();resolve()};const onError=()=>{cleanup();reject(new Error("保存音声を読み込めませんでした"))};
   media.addEventListener("loadedmetadata",onReady,{once:true});media.addEventListener("error",onError,{once:true});
  });
  source=audioContext.createMediaElementSource(media);
  let batchStartAttempted=false,completed=0,skipped=0;const pendingResults=[];
  try{
   batchStartAttempted=true;
   await requestSpeakerBackfillControl("speaker-backfill-start","speaker-backfill-started",120000,{expectedSpeakers:Math.max(1,Math.min(20,Math.floor(Number(settings.speakerCount)||2)))});
   for(const segment of targets){
    if(!asrReady||!asrWorker)throw new Error("ASR Workerが停止しました");
    const capture=await captureSpeakerSegmentPcm(media,source,segment);
    if(!capture){skipped++;continue;}
    const results=await requestSpeakerBackfill(capture.samples,capture.segment);
    pendingResults.push(...results);completed++;
    status("話者特徴量を再計算中… "+completed+"/"+targets.length,true);
   }
  }finally{
   if(batchStartAttempted)try{await requestSpeakerBackfillControl("speaker-backfill-end","speaker-backfill-ended")}catch(cleanupError){console.warn("Speaker batch cleanup failed",cleanupError)}
  }
  if(!completed)throw new Error("有効なPCM区間を取得できませんでした");
  applySpeakerBackfill(pendingResults);
  status(skipped?("話者IDを一部更新しました（"+completed+"/"+targets.length+"件。"+skipped+"件は音声区間を取得できませんでした）"):"既存チャンクの話者IDを更新しました（本文・タイムスタンプ維持）");
 }catch(error){console.error("Speaker-only streaming backfill failed",error);status("話者再解析に失敗: "+error.message)}
 finally{
  try{media?.pause();media?.removeAttribute("src");media?.load();source?.disconnect()}catch(error){console.warn("Speaker backfill media cleanup failed",error)}
  if(workletNode)try{await stopLivePcm({flushAsr:false})}catch(error){console.warn("Speaker backfill PCM cleanup failed",error)}
  textArea.readOnly=previousTranscriptReadOnly;if(modeButton)modeButton.disabled=previousModeDisabled;
  speakerBackfillRunning=false;
 }
}
function applySpeakerBackfill(results){
 const ordered=[...results].sort((a,b)=>{const sa=transcriptSegments[Number(a.id)],sb=transcriptSegments[Number(b.id)];return (sa?.labelStart??0)-(sb?.labelStart??0)});
 for(const result of ordered){
  const seg=transcriptSegments[Number(result.id)];
  if(!seg||seg.speaker||!result.speaker)continue;
  const existingPrefix=textArea.value.slice(seg.labelStart,seg.labelEnd);
  const timestampPrefix=existingPrefix.match(/^\[[^\]]+\]\s*/)?.[0]||"";
  const label=timestampPrefix+"["+result.speaker+"] ",old=seg.labelEnd-seg.labelStart,oldEnd=seg.end,delta=label.length-old;
  internalTranscriptUpdate=true;
  try{
   textArea.setRangeText(label,seg.labelStart,seg.labelEnd,"preserve");
   seg.labelEnd=seg.labelStart+label.length;seg.start+=delta;seg.end+=delta;transcriptLogicalLength+=delta;seg.speaker=result.speaker;
   for(const item of transcriptSegments){if(item!==seg&&item.start>=oldEnd){item.start+=delta;item.end+=delta;item.labelStart+=delta;item.labelEnd+=delta}}
  }finally{internalTranscriptUpdate=false}
 }
 persistTranscript();updatePlaybackAvailability();
}

function applySpeakerLabelToTranscript(data){
 const t0=Number(data.t0),t1=Number(data.t1);
 const seg=transcriptSegments.find(item=>Math.abs(Number(item.t0)-t0)<0.03&&Math.abs(Number(item.t1)-t1)<0.03);
 if(!seg)return false;
 const speaker=String(data.speaker??data.id??"").trim();
 const speakerName=String(data.speakerName??data.name??"").trim();
 const label=settings.speakerDisplay?(speakerName?"["+speakerName+"] ":speaker?"["+speaker+"] ":""):"";
 const oldEnd=seg.end,oldLength=seg.labelEnd-seg.labelStart,delta=label.length-oldLength;
 internalTranscriptUpdate=true;
 try{
  textArea.setRangeText(label,seg.labelStart,seg.labelEnd,"preserve");
  seg.labelEnd=seg.labelStart+label.length;seg.start+=delta;seg.end+=delta;
  transcriptLogicalLength+=delta;seg.speaker=speaker;seg.speakerName=speakerName;
  for(const item of transcriptSegments){
   if(item!==seg&&item.start>=oldEnd){item.start+=delta;item.end+=delta;item.labelStart+=delta;item.labelEnd+=delta}
  }
 }finally{internalTranscriptUpdate=false}
 persistTranscript();updatePlaybackAvailability();return true;
}
function captureFileTranscriptSnapshot(){flushTranscriptPersistence();return{text:textArea.value,logicalLength:transcriptLogicalLength,segments:transcriptSegments.map(segment=>({...segment}))};}
function restoreFileTranscriptSnapshot(snapshot){if(!snapshot)return;if(transcriptPersistTimer){clearTimeout(transcriptPersistTimer);transcriptPersistTimer=0}if(transcriptTypingTimer){clearTimeout(transcriptTypingTimer);transcriptTypingTimer=0}transcriptQueue.length=0;internalTranscriptUpdate=true;try{textArea.value=snapshot.text;transcriptSegments=snapshot.segments.map(segment=>({...segment}));transcriptLogicalLength=snapshot.logicalLength;fitTranscriptArea()}finally{internalTranscriptUpdate=false}persistTranscript();updatePlaybackAvailability();}
function mapFilePcmTime(value){return filePcmTimelineActive?filePcmTimeline.map(value):value;}
function workerMessage({data}){
 if(data.type==="log")return;
 if(data.type==="audio-ack"){activeFileJob?.recordAsr(Number(data.processingMs)||0);if(offlinePcmTransport.ack(data.sequence))return;workletNode?.port.postMessage({type:"ack",sequence:data.sequence});return;}
 if(data.type==="engine-stats"){try{if(activeFileJob)activeFileJob.metrics.engineStats=JSON.parse(data.stats||"{}")}catch(error){console.warn("ASR engine metrics parse failed",error)}return;}
 if(data.type==="audio-file-progress"){const submitted=Number(data.submittedPcm)||0;if(activeFileJob&&!activeFileJob.terminal)while(activeFileJob.submittedPcm<submitted)activeFileJob.markPcmSubmitted();const seconds=Math.floor(Number(data.duration)||0);const total=Number(data.totalFrames)>0?Math.ceil(Number(data.totalFrames)/Number(data.sampleRate)||0):null;status("音声をストリーミング認識中… "+seconds+"秒"+(total?" / "+total+"秒":""),true);return;}
 if(data.type==="audio-file-enrollment"){const samples=data.samples instanceof Float32Array?data.samples:new Float32Array(data.samples||[]);enrollmentChunks=samples.length?[samples]:[];enrollmentSamples=samples.length;return;}
 if(data.type==="flushed"){if(pendingAsrFlush?.worker===asrWorker){const error=asrOperationError;asrOperationError=null;if(error)pendingAsrFlush.reject(error);else pendingAsrFlush.resolve()}return}
 if(data.type==="error"){const error=new Error(data.message||"ASR worker failed");const offline=data.sequence!==undefined&&offlinePcmTransport.reject(data.sequence,error);offlinePcmTransport.failAll(error);if(!offline&&data.sequence!==undefined){workletNode?.port.postMessage({type:"ack",sequence:data.sequence});try{activePcmMediaElement?.pause()}catch(pauseError){console.warn("Stopping failed PCM media source failed",pauseError)}if(recorder?.state==="recording")stopBtn.click()}asrOperationError=error;if(pendingAsrFlush?.worker===asrWorker)pendingAsrFlush.reject(error);status("ASRエラー: "+error.message);console.error(error);return}
 if(data.type==="options-effective"){try{const parsed=JSON.parse(data.options);console.info("ASR effective options",parsed);status("ASR設定を読み込みました")}catch(error){console.error("ASR option diagnostic parse failed",data.options,error);status("ASR設定の診断に失敗しました")}return;}
 if(data.type==="model-file-ready"){status("モデル準備 "+data.completed+"/"+data.total+"："+data.path.split("/").pop(),true);return}
 if(data.type==="model-cache-hit"){status("端末内モデルを復元中… "+data.path.split("/").pop(),true);return}
 if(data.type==="model-cached"){status("モデルを端末に保存しました："+data.path.split("/").pop(),true);return}
 if(data.type==="models-ready"){status("全"+data.count+"モデルを端末内に保存しました");return}
 if(data.type==="speaker-profiles"){try{speakerProfiles=JSON.parse(data.profiles||"[]");renderSpeakerProfiles()}catch(e){console.warn(e)}return}
 if(data.type==="speaker-enrolled"){try{speakerProfiles=JSON.parse(data.profiles||"[]");renderSpeakerProfiles();asrWorker?.postMessage({type:"speaker-save"})}catch{}status("声紋を登録しました ("+data.added+" サンプル)");return}
 if(data.type==="speaker-saved"){status("声紋を暗号化して端末に保存しました");return}
 if(data.type==="speaker-labeled"){applySpeakerLabelToTranscript(data);status("選択区間の話者ラベルを更新しました");return}
 if(data.type==="speaker-relabeled"){status("会議全体の話者ラベルを再判定しました");return}
 if(data.type==="speaker-merged"){status("話者を統合しました");return}
 if(data.type==="speaker-capabilities"&&(!data.diarization||!data.voiceprint)){status("話者識別機能を初期化できませんでした");return}
 if(data.type==="ready"){asrReady=true;markModelSetupReady();asrWorker?.postMessage({type:"speaker-profiles"});status("日本語音声認識・話者識別の準備完了");return}
 if(data.type==="asr-event"){
  const event={...(data.event||{})};
  if(event.type===2&&Number(event.lostHeadSec)>0&&activeFileJob)activeFileJob.metrics.lostHeadSec=(Number(activeFileJob.metrics.lostHeadSec)||0)+Number(event.lostHeadSec)
  if(filePcmTimelineActive){
   if(Number.isFinite(Number(event.t0)))event.t0=mapFilePcmTime(event.t0);
   if(Number.isFinite(Number(event.t1)))event.t1=mapFilePcmTime(event.t1);
  }
  if(event.type===9){applySpeakerLabelToTranscript(event);return}
  if(event.type===8){status("複数話者の重なりを検出しました");return}
  if(event.text&&event.text.trim()){
    if(event.type===2){const stamp=settings.timestamps?"["+new Date().toLocaleTimeString("ja-JP",{hour:"2-digit",minute:"2-digit",second:"2-digit"})+"] ":"";const speakerId=String(event.speaker??"").trim();const speakerName=event.speakerStatus==="identified"?String(event.speakerName||""):"";const speakerLabel=settings.speakerDisplay?(speakerName?"["+speakerName+"] ":speakerId?"["+speakerId+"] ":""):"";const recognizedText=normalizeTranscriptText(event.text).trim();enqueueTranscriptUtterance(stamp,speakerLabel,recognizedText,event)}
   else if(event.type===1){status("認識中… "+event.text.trim(),true)}
  }
  return;
 }
 if(data.type==="accepted"||data.type==="flushed"||data.type==="closed")return;
}
async function sendOfflinePcm(samples){
 if(!asrReady||!asrWorker)throw new Error("ASR engine is not ready");
 const worker=asrWorker,chunkSize=16000;
 for(let offset=0;offset<samples.length;offset+=chunkSize){
  activeFileJob?.assertActive();if(asrOperationError)throw asrOperationError;
  const block=samples.slice(offset,Math.min(samples.length,offset+chunkSize));
  if(enrollmentSamples<ENROLLMENT_MAX_SAMPLES){const keep=Math.min(block.length,ENROLLMENT_MAX_SAMPLES-enrollmentSamples);if(keep>0){enrollmentChunks.push(block.subarray(0,keep).slice());enrollmentSamples+=keep}}
  activeFileJob?.markPcmSubmitted();
  const ackStartedAt=performance.now();try{const pendingAck=offlinePcmTransport.send(worker,block,{signal:activeFileJob?.signal});activeFileJob?.observeQueue(offlinePcmTransport.pendingCount);await pendingAck}finally{activeFileJob?.recordPcmAckWait(performance.now()-ackStartedAt)}
 }
}
function awaitWithAbort(value,signal){
 const promise=Promise.resolve(value);
 if(!signal)return promise;
 const abortError=()=>signal.reason instanceof Error?signal.reason:Object.assign(new Error("File transcription was cancelled"),{name:"AbortError"});
 if(signal.aborted)return Promise.reject(abortError());
 return new Promise((resolve,reject)=>{
  let settled=false;
  const finish=(error,result)=>{if(settled)return;settled=true;signal.removeEventListener("abort",onAbort);error?reject(error):resolve(result)};
  const onAbort=()=>finish(abortError());
  signal.addEventListener("abort",onAbort,{once:true});
  promise.then(result=>finish(null,result),finish);
  if(signal.aborted)onAbort();
 });
}
async function decodeAudioBlobAt16k(blob,{signal}={}){
 if(typeof OfflineAudioContext==="undefined")throw new Error("オフライン音声デコードに対応していません");
 const decoder=new OfflineAudioContext(1,1,16000);
 const encoded=await awaitWithAbort(blob.arrayBuffer(),signal);
 const decoded=await awaitWithAbort(decoder.decodeAudioData(encoded),signal);
 if(decoded.sampleRate!==16000)throw new Error("音声デコードのサンプルレートが16kHzではありません");
 return decoded;
}
async function transcribeDecodedAudioBuffer(decoded){
 const channels=Array.from({length:decoded.numberOfChannels},(_,index)=>decoded.getChannelData(index));
 const total=decoded.length,chunkSize=16000;
 for(let offset=0;offset<total;offset+=chunkSize){
  activeFileJob?.assertActive();
  const length=Math.min(chunkSize,total-offset);
  const mono=new Float32Array(length);
  for(let channel=0;channel<channels.length;channel++){
   const input=channels[channel];
   for(let i=0;i<length;i++)mono[i]+=input[offset+i]/channels.length;
  }
  await sendOfflinePcm(mono);
  const seconds=Math.min(total,offset+length)/16000;
  if(Math.floor(seconds)%10===0)status("音声を高速認識中… "+Math.floor(seconds)+"/"+Math.ceil(total/16000)+"秒",true);
 }
}
async function transcribeAudioBlobWithLibrary(blob,{signal}={}){
 if(!asrReady||!asrWorker)throw new Error("ASR engine is not ready");
 const worker=asrWorker,requestId=nextAudioBatchId++,dispatchStartedAt=performance.now();
 const buffer=await awaitWithAbort(blob.arrayBuffer(),signal);
 if(signal?.aborted)throw signal.reason||Object.assign(new Error("File transcription was cancelled"),{name:"AbortError"});
 return await new Promise((resolve,reject)=>{
  let cancelTimer=0,settled=false;
  const cleanup=()=>{clearTimeout(cancelTimer);worker.removeEventListener("message",listener);worker.removeEventListener("error",onError);worker.removeEventListener("messageerror",onMessageError);signal?.removeEventListener("abort",onAbort)};
  const finish=(error,value)=>{if(settled)return;settled=true;cleanup();error?reject(error):resolve(value)};
  const listener=({data})=>{
   if(data.requestId!==requestId)return;
   if(data.type==="audio-file-complete"){if(activeFileJob){const workerMs=Number(data.processingMs)||0,stages=data.stageTimingsMs||{};activeFileJob.recordAsr(Number(data.engineWallMs)||0);activeFileJob.metrics.libraryWorkerMs=workerMs;activeFileJob.metrics.libraryDispatchOverheadMs=Math.max(0,performance.now()-dispatchStartedAt-workerMs);activeFileJob.metrics.libraryInputWriteMs=Number(stages.inputWriteMs)||0;activeFileJob.metrics.libraryReaderOpenMs=Number(stages.readerOpenMs)||0;activeFileJob.metrics.libraryReaderReadMs=Number(stages.readerReadMs)||0;activeFileJob.metrics.libraryPcmCopyMs=Number(stages.pcmCopyMs)||0;activeFileJob.metrics.libraryPcmPushMs=Number(stages.pcmPushMs)||0;activeFileJob.metrics.libraryResampleMs=Number(stages.resampleMs)||0;activeFileJob.metrics.libraryYieldMs=Number(stages.cooperativeYieldMs)||0;activeFileJob.metrics.libraryFlushMs=Number(stages.flushMs)||0;activeFileJob.metrics.libraryWorkerOtherMs=Number(stages.workerOtherMs)||0;activeFileJob.metrics.libraryReaderReadCalls=Number(data.audioReaderReadCalls)||0;activeFileJob.metrics.libraryAudioReaderBlockFrames=Number(data.audioReaderBlockFrames)||0;const pushStats=data.pcmPushDistribution||{};activeFileJob.metrics.libraryPcmPushCalls=Number(pushStats.count)||0;activeFileJob.metrics.libraryPcmPushSampleCount=Number(pushStats.sampleCount)||0;activeFileJob.metrics.libraryPcmPushSamples=Number(data.pcmPushSamples)||0;activeFileJob.metrics.libraryPcmPushMeanMs=Number(pushStats.meanMs)||0;activeFileJob.metrics.libraryPcmPushP50Ms=Number(pushStats.p50Ms)||0;activeFileJob.metrics.libraryPcmPushP95Ms=Number(pushStats.p95Ms)||0;activeFileJob.metrics.libraryPcmPushMaxMs=Number(pushStats.maxMs)||0;const eventStats=data.asrEventMetrics||{};activeFileJob.metrics.libraryAsrEventCount=Number(eventStats.count)||0;activeFileJob.metrics.libraryAsrEventBridgeMs=Number(eventStats.bridgeMs)||0;activeFileJob.metrics.libraryAsrEventBridgeMaxMs=Number(eventStats.bridgeMaxMs)||0;activeFileJob.metrics.libraryAsrEventCountsByType=eventStats.byType||{};activeFileJob.metrics.libraryDiarizationMs=Number(data.engineDiarizationMs)||0;activeFileJob.metrics.libraryPunctuationMs=Number(data.enginePunctuationMs)||0;activeFileJob.metrics.libraryAudioSec=Number(data.engineAudioSec)||0;activeFileJob.metrics.libraryEngineOptionsEffective=String(data.engineOptionsEffective||"{}");activeFileJob.metrics.audioReaderFormat=String(data.format||"");activeFileJob.metrics.audioSourceSampleRate=Number(data.sampleRate)||0;activeFileJob.metrics.audioSourceChannels=Number(data.channels)||0}finish(null,data)}
   else if(data.type==="audio-file-unsupported")finish(null,null);
   else if(data.type==="audio-file-cancelled")finish(Object.assign(new Error("File transcription was cancelled"),{name:"AbortError"}));
   else if(data.type==="audio-file-error")finish(new Error(data.message||"Audio file decoding failed"));
  };
  const onError=event=>finish(new Error(event.message||"ASR Worker failed while decoding audio"));
  const onMessageError=()=>finish(new Error("ASR Worker audio-reader message could not be deserialized"));
  const onAbort=()=>{
   try{worker.postMessage({type:"audio-file-cancel",requestId})}catch{}
   cancelTimer=setTimeout(()=>finish(Object.assign(new Error("Audio decoder did not stop after cancellation"),{name:"AbortError"})),15000);
  };
  worker.addEventListener("message",listener);worker.addEventListener("error",onError);worker.addEventListener("messageerror",onMessageError);
  signal?.addEventListener("abort",onAbort,{once:true});
  if(signal?.aborted){onAbort();return}
  try{worker.postMessage({type:"audio-file",requestId,buffer,name:String(blob.name||"audio-input")},[buffer])}
  catch(error){finish(error)}
 });
}

async function getMediaDuration(media){
 try{
  if(media.readyState<1)await new Promise((resolve,reject)=>{
   let timer=0;
   const cleanup=()=>{clearTimeout(timer);media.removeEventListener("loadedmetadata",onReady);media.removeEventListener("error",onError)};
   const onReady=()=>{cleanup();resolve()};
   const onError=()=>{cleanup();reject(new Error("メディアのメタデータを読み込めませんでした"))};
   timer=setTimeout(()=>{cleanup();reject(new Error("メディアのメタデータ読み込みがタイムアウトしました"))},10000);
   media.addEventListener("loadedmetadata",onReady,{once:true});media.addEventListener("error",onError,{once:true});
  });
 }catch(error){console.warn("Media duration unavailable; using bounded playback fallback",error);return null}
 const duration=Number(media.duration);return Number.isFinite(duration)&&duration>0?duration:null;
}
async function seekMediaToStart(media){
 if(media.readyState<1)await new Promise((resolve,reject)=>{
  let timer=0;
  const cleanup=()=>{clearTimeout(timer);media.removeEventListener("loadedmetadata",onReady);media.removeEventListener("error",onError)};
  const onReady=()=>{cleanup();resolve()};
  const onError=()=>{cleanup();reject(new Error("動画メタデータを読み込めませんでした"))};
  timer=setTimeout(()=>{cleanup();reject(new Error("動画メタデータの読み込みがタイムアウトしました"))},15000);
  media.addEventListener("loadedmetadata",onReady,{once:true});
  media.addEventListener("error",onError,{once:true});
 });
 if(!Number.isFinite(media.duration)||media.duration<=0)throw new Error("動画の長さを取得できません");
 if(Math.abs(Number(media.currentTime)||0)<0.01&&!media.seeking)return;
 await new Promise((resolve,reject)=>{
  let timer=0,settled=false;
  const cleanup=()=>{clearTimeout(timer);media.removeEventListener("seeked",onSeeked);media.removeEventListener("error",onError)};
  const finish=error=>{if(settled)return;settled=true;cleanup();error?reject(error):resolve()};
  const onSeeked=()=>Math.abs(media.currentTime)<0.05?finish():null;
  const onError=()=>finish(new Error("動画の先頭シークに失敗しました"));
  timer=setTimeout(()=>finish(new Error("動画の先頭シークがタイムアウトしました")),15000);
  media.addEventListener("seeked",onSeeked);
  media.addEventListener("error",onError);
  try{
   media.currentTime=0;
   if(!media.seeking&&Math.abs(media.currentTime)<0.05)finish();
  }catch(error){finish(error)}
 });
}
async function transcribeAudioByFastPlayback(){
 if(!audioUrl)throw new Error("音声ファイルの再生URLがありません");
 const fileMedia=new Audio();fileMedia.preload="auto";fileMedia.src=audioUrl;fileMedia._vnnFileTranscription=true;fileMedia.playbackRate=4;fileMedia.preservesPitch=true;fileMedia.webkitPreservesPitch=true;
 try{
  if(!audioContext||audioContext.state==="closed")audioContext=new AudioContext({latencyHint:"interactive"});
  const fileSource=audioContext.createMediaElementSource(fileMedia);
  await connectLivePcmSource(fileSource,null,fileMedia,null,{blockSamples:16000,maxPending:50});
  activeFileJob?.assertActive();
  await new Promise((resolve,reject)=>{
   let settled=false;
   const finish=error=>{if(settled)return;settled=true;fileMedia.onended=null;fileMedia.onerror=null;fileMedia.onpause=null;error?reject(error):resolve()};
   fileMedia.onended=()=>finish();
   fileMedia.onerror=()=>finish(new Error("音声ファイルの再生・デコードに失敗しました"));
   fileMedia.onpause=()=>{if(fileMedia.ended||Number.isFinite(fileMedia.duration)&&fileMedia.currentTime>=fileMedia.duration-0.05)finish();else finish(new Error("音声ファイルの再生が中断されました"))};
   fileMedia.play().catch(finish);
  });
 }finally{
  try{fileMedia.pause();fileMedia.playbackRate=1;fileMedia._vnnFileTranscription=false;fileMedia.removeAttribute("src");fileMedia.load()}catch(error){console.warn("File media cleanup failed",error)}
  if(activePcmMediaElement===fileMedia&&workletNode)await stopLivePcm({flushAsr:!activeFileJob?.cancelled,signal:activeFileJob?.signal});
 }
 filePcmTimelineActive=false;filePcmTimeline.reset();filePcmSampleCursor=0;
 if(asrOperationError)throw asrOperationError;
}
async function ensureAsr(){
 if(asrReady&&settingsDirty){offlinePcmTransport.failAll(new Error("ASR engine is being reconfigured"));asrWorker?.terminate();asrWorker=null;asrReady=false;settingsDirty=false;}
 if(asrReady)return;
 if(asrStarting)return asrStarting;
 asrStarting=(async()=>{
  if(!window.Worker||!window.AudioWorkletNode||!window.AudioContext)throw new Error("このブラウザはAudioWorklet/Workerに対応していません");
  asrWorker=new Worker("./web/wasm/asr-worker.js");
  asrWorker.onmessage=workerMessage;
  asrWorker.onerror=e=>{const failedWorker=asrWorker,detail=e.message||"unknown worker error",error=new Error(detail);offlinePcmTransport.failAll(error);asrOperationError=error;if(pendingAsrFlush?.worker===failedWorker)pendingAsrFlush.reject(error);try{failedWorker?.terminate()}catch{}if(asrWorker===failedWorker){asrWorker=null;asrReady=false}status("Workerエラー: "+detail);console.error("ASR_WORKER_ERROR",detail,e.filename||"",e.lineno||0)};
  asrWorker.onmessageerror=()=>{const failedWorker=asrWorker,error=new Error("ASR Worker message could not be deserialized");offlinePcmTransport.failAll(error);asrOperationError=error;if(pendingAsrFlush?.worker===failedWorker)pendingAsrFlush.reject(error);try{failedWorker?.terminate()}catch{}if(asrWorker===failedWorker){asrWorker=null;asrReady=false}status("Worker通信エラー: "+error.message)};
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
  asrOperationError=null;
  asrWorker.postMessage({
   type:"init",
   wasmJsUrl:new URL("./web/wasm/dist/sherpa_embed_asr_wasm.js",location.href).toString(),
   wasmBaseUrl:new URL("./web/wasm/dist/",location.href).toString(),
   modelRoot:"/models",modelSubdir:"ja",modelFiles:MODEL_FILES,
   vadModelPath:"/models/silero_vad.onnx",
   numThreads:Number(new URLSearchParams(location.search).get("wasmThreads"))||1,
   modelPaths:{tokens:"tokens.txt",encoder:"encoder-epoch-99-avg-1.int8.onnx",decoder:"decoder-epoch-99-avg-1.onnx",joiner:"joiner-epoch-99-avg-1.onnx"},dictionary:settings.dictionary.map(item=>({term:item.word,reading:item.reading||null,aliases:item.variants||[]})),options:"vad_threshold="+settings.vadSensitivity+";vad_min_silence="+settings.minSilence+";max_active_paths="+settings.maxPaths
  });
  settingsDirty=false;
  await ready;
 })();
 try{await asrStarting}catch(error){
  asrWorker?.terminate();asrWorker=null;asrReady=false;
  throw error;
 }finally{asrStarting=null}
}
function updateFilePlaybackRate(mediaElement,queued){
 if(!mediaElement?._vnnFileTranscription)return;
 const current=Number(mediaElement.playbackRate)||1;
 let target=4;
 if(queued>=44)target=0.75;
 else if(queued>=36)target=1;
 else if(queued>=28)target=1.5;
 else if(queued>=22)target=2;
 else if(queued>=16)target=2.5;
 else if(queued>=12)target=3;
 else if(queued>=8)target=3.5;
 if(Math.abs(target-current)<0.001)return;
 try{
  mediaElement.playbackRate=target;
  if("preservesPitch" in mediaElement)mediaElement.preservesPitch=true;
  else if("webkitPreservesPitch" in mediaElement)mediaElement.webkitPreservesPitch=true;
  status("ファイル音声をASR処理速度に合わせて解析中（"+target.toFixed(1)+"倍速）…",true);
 }catch(error){console.warn("Adaptive file playback-rate update failed",error)}
}
async function connectLivePcmSource(node,onPcm=null,mediaElement=null,onPcmError=null,options={}){
 if(!audioContext)audioContext=new AudioContext({latencyHint:"interactive"});
 if(node===videoSourceNode&&videoPlaybackConnected){
  try{node.disconnect(audioContext.destination)}catch(error){console.warn("Video playback output disconnect failed",error)}
  videoPlaybackConnected=false;
 }
 if(audioContext.state==="suspended")await audioContext.resume();
 if(!pcmWorkletModulePromise){pcmWorkletModulePromise=audioContext.audioWorklet.addModule("./web/wasm/pcm-worklet.js").catch(error=>{pcmWorkletModulePromise=null;throw error})}await pcmWorkletModulePromise;
 sourceNode=node;
 workletNode=new AudioWorkletNode(audioContext,"pcm-16k-processor",{numberOfInputs:1,numberOfOutputs:1,channelCount:1,processorOptions:{blockSamples:options.blockSamples||1600,maxPending:options.maxPending||50}});
 activePcmMediaElement=mediaElement;
 filePcmTimeline.reset();filePcmSampleCursor=0;filePcmTimelineActive=!!mediaElement?._vnnFileTranscription;
 const activeWorklet=workletNode;
 if(fileMediaClockTimer)clearInterval(fileMediaClockTimer);
 fileMediaClockTimer=0;
 if(filePcmTimelineActive){
  const postMediaClock=()=>{if(workletNode!==activeWorklet||activePcmMediaElement!==mediaElement)return;activeWorklet.port.postMessage({type:"media-clock",audioTime:audioContext.currentTime,mediaTime:mediaElement.currentTime,playbackRate:mediaElement.paused?0:mediaElement.playbackRate})};
  postMediaClock();mediaElement.addEventListener("play",postMediaClock);mediaElement.addEventListener("pause",postMediaClock);
  activeFileJob?.defer(()=>{mediaElement.removeEventListener("play",postMediaClock);mediaElement.removeEventListener("pause",postMediaClock)});
  fileMediaClockTimer=setInterval(postMediaClock,50);
 }
 activeWorklet.port.onmessage=({data})=>{
  if(data.type==="flushed"){pendingPcmFlush?.();pendingPcmFlush=null;return}
  if(data.type==="backlog"){activeFileJob?.observeQueue(Number(data.queued)||0);updateFilePlaybackRate(mediaElement,Number(data.queued)||0);return}
  if(data.type==="overflow"){const error=new Error("PCM queue limit exceeded");asrOperationError=error;try{onPcmError?.(error)}catch(callbackError){console.warn("PCM overflow callback failed",callbackError)}status("音声処理が追いつきません。録音・再生を停止してください");try{mediaElement?.pause()}catch(error){console.warn("Backpressure media pause failed",error)}if(recorder?.state==="recording")stopBtn.click();return}
  if(data.type!=="pcm")return;
  const samples=data.samples;
  if(activePcmMediaElement?._vnnFileTranscription){
   const duration=samples.length/16000;
   const pcmStart=filePcmSampleCursor/16000;
   const mediaStart=Number.isFinite(data.mediaStart)?data.mediaStart:Math.max(0,(Number(activePcmMediaElement.currentTime)||0)-duration*(Number(activePcmMediaElement.playbackRate)||1));
   const mediaEnd=Number.isFinite(data.mediaEnd)?data.mediaEnd:Number(activePcmMediaElement.currentTime)||mediaStart;
   filePcmTimeline.append({pcmStart,pcmEnd:pcmStart+duration,mediaStart,mediaEnd});
   filePcmSampleCursor+=samples.length;
  }
  if(onPcm){try{onPcm(samples)}finally{activeWorklet.port.postMessage({type:"ack",sequence:data.sequence})}return}
  if(!asrReady||!asrWorker){activeWorklet.port.postMessage({type:"ack",sequence:data.sequence});return}
  if(enrollmentSamples<ENROLLMENT_MAX_SAMPLES){const keep=Math.min(samples.length,ENROLLMENT_MAX_SAMPLES-enrollmentSamples);if(keep>0){enrollmentChunks.push(samples.subarray(0,keep).slice());enrollmentSamples+=keep}}
  try{if(activeFileJob&&activePcmMediaElement?._vnnFileTranscription)activeFileJob.markPcmSubmitted();asrWorker.postMessage({type:"audio",samples,sequence:data.sequence},[samples.buffer])}
  catch(error){asrOperationError=error;activeWorklet.port.postMessage({type:"ack",sequence:data.sequence});try{mediaElement?.pause()}catch{}}
 };
 sourceNode.connect(workletNode);
 silentNode=audioContext.createGain();silentNode.gain.value=0;
 workletNode.connect(silentNode);silentNode.connect(audioContext.destination);
}
async function startLivePcm(stream){if(!audioContext)audioContext=new AudioContext({latencyHint:"interactive"});await connectLivePcmSource(audioContext.createMediaStreamSource(stream));}
function waitForAsrFlush({signal}={}){
 if(activeFileJob&&(activeFileJob.state==="preparing"||activeFileJob.state==="streaming"))activeFileJob.beginFlush();
 if(signal?.aborted){const error=new Error("File transcription was cancelled");error.name="AbortError";return Promise.reject(error)}
 if(!asrReady||!asrWorker)return Promise.resolve();
 const worker=asrWorker,flushStartedAt=performance.now();
 return new Promise((resolve,reject)=>{
  let timeout=0,abortListener=null;
  const finish=error=>{
   if(pendingAsrFlush!==pending)return;
   clearTimeout(timeout);pendingAsrFlush=null;
   if(signal&&abortListener)signal.removeEventListener("abort",abortListener);
   activeFileJob?.recordStage("flushMs",performance.now()-flushStartedAt);
   if(error)reject(error);else resolve();
  };
  const pending={worker,resolve:()=>finish(),reject:error=>finish(error)};
  pendingAsrFlush=pending;
  timeout=setTimeout(()=>finish(new Error("ASR最終認識の応答がタイムアウトしました")),15000);
  if(signal){abortListener=()=>{const error=new Error("File transcription was cancelled");error.name="AbortError";finish(error)};signal.addEventListener("abort",abortListener,{once:true});if(signal.aborted)abortListener()}
  try{worker.postMessage({type:"flush"})}catch(error){finish(error)}
 });
}
async function stopLivePcm({flushAsr=true,drainWorklet=true,signal}={}){
 const activeWorklet=workletNode,activeSource=sourceNode;let flushError=null;
 if(fileMediaClockTimer){clearInterval(fileMediaClockTimer);fileMediaClockTimer=0;}
 try{
  if(activeWorklet&&drainWorklet)await new Promise((resolve,reject)=>{
   let settled=false,timer=0,abortListener=null;
   const finish=error=>{if(settled)return;settled=true;clearTimeout(timer);if(signal&&abortListener)signal.removeEventListener("abort",abortListener);pendingPcmFlush=null;error?reject(error):resolve()};
   pendingPcmFlush=()=>finish();
   timer=setTimeout(()=>finish(new Error("AudioWorklet PCM drain timed out")),15000);
   if(signal){abortListener=()=>{const error=new Error("File transcription was cancelled");error.name="AbortError";finish(error)};signal.addEventListener("abort",abortListener,{once:true});if(signal.aborted)abortListener()}
   try{activeWorklet.port.postMessage({type:"flush"})}catch(error){finish(error)}
  });
 }catch(error){flushError=error}
 try{activeWorklet?.disconnect();activeSource?.disconnect();silentNode?.disconnect()}catch(error){console.warn("PCM graph disconnect failed",error)}
 if(activeSource===videoSourceNode)videoPlaybackConnected=false;
 const completedMediaElement=activePcmMediaElement;
 if(completedMediaElement===document.querySelector("#videoPreview")){
  try{completedMediaElement.playbackRate=1;completedMediaElement._vnnFileTranscription=false}
  catch(error){console.warn("Video playback-rate reset failed",error)}
 }
 activePcmMediaElement=null;silentNode=null;workletNode=null;sourceNode=null;
 if(flushAsr&&asrReady){status("録音停止: ASRが最後の認識結果を確定しています…",true);try{await waitForAsrFlush({signal})}catch(error){flushError=flushError||error}}
 try{activeWorklet?.port.close();if(audioContext&&audioContext.state==="running")await audioContext.suspend()}catch(error){console.warn("PCM context suspend failed",error)}
 if(flushError)throw flushError;
}
$("#audioInputModeSetting").addEventListener("change",event=>{if(recorder?.state==="recording"){event.target.value=audioInputMode;status("録音中は入力方式を変更できません");return}audioInputMode=event.target.value;settings.audioInputMode=audioInputMode;persistSettings();status(audioInputMode==="system"?"入力方式: ブラウザタブ・画面/システム音声":"入力方式: マイク")});

recordBtn.addEventListener("click",async()=>{
 if(recordingFinalizing){status("録音データを確定しています…");return}
 if(speakerBackfillRunning){status("話者再解析が終了してから録音を開始してください");return}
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
  if(!audioContext||audioContext.state==="closed")audioContext=new AudioContext({latencyHint:"interactive"});
  const [capturedStream]=await Promise.all([activeAudioSource.start(),audioContext.resume()]);
  mediaStream=capturedStream;
  if(!mediaStream?.getAudioTracks?.().length)throw new Error("音声トラックを取得できませんでした");
  if(navigator.storage?.persist){navigator.storage.persist().then(persisted=>console.info("Persistent storage granted:",persisted)).catch(error=>console.warn("Persistent storage request failed",error))}
  await ensureAsr();
  asrOperationError=null;
  await startLivePcm(mediaStream);
  videoFile=null;
  const previewVideo=$("#videoPreview"),previewAudio=$("#fileAudioPreview");
  previewVideo.pause();previewVideo.removeAttribute("src");previewVideo.load();previewVideo.hidden=true;
  if(previewVideo._vnnUrl){URL.revokeObjectURL(previewVideo._vnnUrl);previewVideo._vnnUrl=null}
  previewAudio.pause();previewAudio.removeAttribute("src");previewAudio.load();previewAudio.hidden=true;
  if(fileAudioUrl){URL.revokeObjectURL(fileAudioUrl);fileAudioUrl=null}
  $("#filePreviewPanel").hidden=true;$("#fileTranscribeBtn").disabled=true;
  resetTranscriptPlaybackSegments();discardPlaybackAudio();
  chunks=[];enrollmentChunks=[];enrollmentSamples=0;
  const sessionRecorder=new MediaRecorder(mediaStream);
  recordingFinalizationPromise=new Promise(resolve=>{resolveRecordingFinalization=resolve});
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
    resolveRecordingFinalization?.();resolveRecordingFinalization=null;recordingFinalizationPromise=null;
   }
  };
  sessionRecorder.start(500);startedAt=Date.now();setTimer();timerId=setInterval(setTimer,1000);recordBtn.textContent="■";recordBtn.disabled=false;stopBtn.disabled=false;
  status(audioInputMode==="system"?"共有音声・日本語認識中…":"録音・日本語認識中…",true);
 }catch(err){
  const message=err.name==="NotAllowedError"?(audioInputMode==="system"?"画面・音声共有が許可されていません":"マイクの使用が許可されていません"):err.message||"認識を開始できません";
  status("開始エラー: "+message);console.error(err);
  try{await activeAudioSource?.stop()}catch(cleanupError){console.warn(cleanupError)}
  activeAudioSource=null;mediaStream=null;recordBtn.textContent="●";recordBtn.disabled=false;stopBtn.disabled=true;
  try{if(audioContext&&audioContext.state!=="closed")await audioContext.close()}catch{}audioContext=null;pcmWorkletModulePromise=null;videoSourceNode=null;
 }
});
stopBtn.addEventListener("click",async()=>{
 const sessionRecorder=recorder;
 if(sessionRecorder?.state!=="recording"||recordingFinalizing)return;
 stopBtn.disabled=true;recordingFinalizing=true;recordBtn.textContent="…";recordBtn.disabled=true;
 clearInterval(timerId);timerId=null;
 status("録音停止: 入力を停止しています…",true);
 try{
  if(sessionRecorder.state==="recording")sessionRecorder.stop();
  try{await activeAudioSource?.stop()}catch(error){console.warn("Capture stop failed",error)}
  activeAudioSource=null;
  status("録音停止: 最後の音声データを認識しています…",true);
  await stopLivePcm();
  status("録音停止: 音声データを保存しています…",true);
  await recordingFinalizationPromise;
  status("録音・認識を終了しました");
 }catch(error){
  console.error("Recording stop/finalization failed",error);
  status("停止処理でエラーが発生しました。認識器を再初期化します");
  asrWorker?.terminate();asrWorker=null;asrReady=false;
  if(sessionRecorder.state==="recording")sessionRecorder.stop();
  try{await recordingFinalizationPromise}catch(finalizeError){console.warn("Recorder finalization wait failed",finalizeError)}
 }finally{
  if(sessionRecorder.state!=="recording"){
   recordingFinalizing=false;recordBtn.textContent="●";recordBtn.disabled=false;stopBtn.disabled=true;
  }
 }
});
$("#openAudioFromSettings").addEventListener("click",()=>$("#audioFileInput").click());
$("#cancelFileTranscribeBtn").addEventListener("click",()=>activeFileJob?.cancel());
$("#fileTranscribeBtn").addEventListener("click",async()=>{
 const video=$("#videoPreview"),button=$("#fileTranscribeBtn"),cancelButton=$("#cancelFileTranscribeBtn");
 let job=null,jobCompleted=false,transcriptSnapshot=null,previousReadOnly=textArea.readOnly,modeButton=$("#modeToggle"),previousModeDisabled=!!modeButton?.disabled;
 if(!videoFile&&!audioBlob){status("先に音声・動画ファイルを選択してください");return}
 if(recorder?.state==="recording"||recordingFinalizing||workletNode||speakerBackfillRunning||fileTranscriptionRunning){status("他の音声処理が終了してから実行してください");return}
 fileTranscriptionRunning=true;
 button.disabled=true;$("#openAudioFromSettings").disabled=true;
 try{
  if(!asrReady&&!hasConfirmedModelSetup()&&!confirm("初回は日本語ASR・VAD・話者識別モデルをダウンロードします。完了後はオフラインで利用できます。続行しますか？"))return;
  job=new window.VnnFilePipeline.FileJob({onCancel:()=>{try{video.pause();activePcmMediaElement?.pause()}catch(error){console.warn("Stopping cancelled file media failed",error)}}});
  job.defer(async()=>{if(workletNode||sourceNode||silentNode)await stopLivePcm({flushAsr:false,drainWorklet:false});else if(audioContext?.state==="running")await audioContext.suspend();filePcmTimelineActive=false;filePcmTimeline.reset();filePcmSampleCursor=0;video.onended=null;video.onerror=null;video.onpause=null;video.playbackRate=1;video._vnnFileTranscription=false;});
  activeFileJob=job;cancelButton.hidden=false;cancelButton.disabled=false;
  if(!asrReady)status("認識モデルを準備しています…",true);
  await ensureAsr();job.assertActive();asrOperationError=null;job.startProcessing();transcriptSnapshot=captureFileTranscriptSnapshot();previousReadOnly=textArea.readOnly;previousModeDisabled=!!modeButton?.disabled;textArea.readOnly=true;if(modeButton)modeButton.disabled=true;
  if(!videoFile){
   if(!audioBlob)throw new Error("音声ファイルが選択されていません");
   status("音声ファイルをデコードしています…",true);
   resetTranscriptPlaybackSegments();enrollmentChunks=[];enrollmentSamples=0;
   let decodedAudio=null;
   const preview=$("#fileAudioPreview"),previewDuration=await getMediaDuration(preview);if(previewDuration!==null)job.setMediaDuration(previewDuration);
   job.assertActive();
   // The updated library can decode supported audio formats incrementally,
   // keeping decoded PCM bounded instead of materializing the whole recording.
   const estimatedDecodedBytes=previewDuration===null?Infinity:previewDuration*16000*4*8;
   let streamedAudio=null;
   if(audioBlob.size<=64*1024*1024){
    try{
     const decodeStartedAt=performance.now();
     streamedAudio=await transcribeAudioBlobWithLibrary(audioBlob,{signal:job.signal});job.assertActive();
     if(streamedAudio){job.recordStage("libraryFileMs",performance.now()-decodeStartedAt);job.setMediaDuration(streamedAudio.duration);job.setMemoryEstimate(audioBlob.size*3+4096*Number(streamedAudio.channels||1)*4+16000*10*4+262144);job.sampleMemory()}
    }catch(decodeError){
     if(job.signal.aborted||decodeError?.name==="AbortError")throw decodeError;
     throw decodeError;
    }
   }
   if(streamedAudio){
    status("音声ファイルのストリーミング認識が完了しました ("+streamedAudio.format+")");
   }else if(audioBlob.size>64*1024*1024||estimatedDecodedBytes>160*1024*1024){
    status("長時間または非対応形式のため低メモリ高速再生モードで解析します…",true);
    await transcribeAudioByFastPlayback();job.assertActive();
   }else{
    try{const decodeStartedAt=performance.now();decodedAudio=await decodeAudioBlobAt16k(audioBlob,{signal:job.signal});job.recordStage("decodeMs",performance.now()-decodeStartedAt);job.setMediaDuration(decodedAudio.duration);job.setMemoryEstimate(decodedAudio.length*decodedAudio.numberOfChannels*Float32Array.BYTES_PER_ELEMENT);job.sampleMemory()}
    catch(decodeError){
     if(job.signal.aborted||decodeError?.name==="AbortError")throw decodeError;
     console.warn("Offline audio decode unavailable; falling back to accelerated media decoding",decodeError);
     status("直接デコードできない形式のため高速再生モードに切り替えます…",true);
     await transcribeAudioByFastPlayback();job.assertActive();
    }
    if(decodedAudio){
     status("音声をライブラリ処理速度で認識しています…",true);
     await transcribeDecodedAudioBuffer(decodedAudio);
     decodedAudio=null;
     await waitForAsrFlush({signal:job.signal});job.assertActive();
    }
   }
   if(asrOperationError)throw asrOperationError;
   flushTranscriptPersistence();status("音声ファイルの文字起こしが完了しました");job.complete();jobCompleted=true;return;
  }
  job.setMediaDuration(video.duration);resetTranscriptPlaybackSegments();discardPlaybackAudio();enrollmentChunks=[];enrollmentSamples=0;
  if(!audioContext||audioContext.state==="closed")audioContext=new AudioContext({latencyHint:"interactive"});
  video.pause();
  await seekMediaToStart(video);job.assertActive();job.setMediaDuration(video.duration);
  video._vnnFileTranscription=true;video.playbackRate=4;video.preservesPitch=true;video.webkitPreservesPitch=true;
  if(!videoSourceNode)videoSourceNode=audioContext.createMediaElementSource(video);
  await connectLivePcmSource(videoSourceNode,null,video,null,{blockSamples:16000,maxPending:50});
  job.assertActive();
  await new Promise((resolve,reject)=>{
   video.onended=resolve;
   video.onerror=()=>reject(new Error("動画の再生に失敗しました"));
   video.onpause=()=>{if(video.ended||video.currentTime>=video.duration)resolve();else reject(new Error("動画再生が中断されました"))};
   status("動画音声を高速解析しています…",true);video.play().catch(reject);
  });
  await stopLivePcm({signal:job.signal});
  filePcmTimelineActive=false;filePcmTimeline.reset();filePcmSampleCursor=0;
  if(asrOperationError)throw asrOperationError;
  flushTranscriptPersistence();status("動画の文字起こしが完了しました");job.complete();jobCompleted=true;
 }catch(error){
  const wasCancelled=!!job?.cancelled||error?.name==="AbortError";
  if(wasCancelled){job?.cancel();status("ファイルの文字起こしをキャンセルしました");}
  else{console.error("File transcription failed",error);job?.fail(error);status("ファイルの文字起こしに失敗しました: "+(error.message||"処理エラー"));}
 }finally{
  if(job?.submittedPcm>0&&!jobCompleted){
   offlinePcmTransport.failAll(new Error("File job ended before PCM stream completed"));
   try{asrWorker?.terminate()}catch{}
   asrWorker=null;asrReady=false;asrStarting=null;
  }
  await job?.finish({deferDone:true});
  if(transcriptSnapshot&&!jobCompleted)restoreFileTranscriptSnapshot(transcriptSnapshot);
  textArea.readOnly=previousReadOnly;if(modeButton)modeButton.disabled=previousModeDisabled;
  filePcmTimelineActive=false;filePcmTimeline.reset();filePcmSampleCursor=0;
  fileTranscriptionRunning=false;button.disabled=false;$("#openAudioFromSettings").disabled=false;
  cancelButton.hidden=true;cancelButton.disabled=true;
  if(activeFileJob===job)activeFileJob=null;
  job?.finalize();
 }
});




$("#audioFileInput").addEventListener("change",async event=>{
 const file=event.target.files?.[0];event.target.value="";if(!file)return;
 if(recorder?.state==="recording"||recordingFinalizing){status("録音の終了処理が完了してからファイルを開いてください");return}
 const isVideo=file.type.startsWith("video/")||(!file.type.startsWith("audio/")&&/\.(mp4|mov|webm|mkv)$/i.test(file.name));
 const video=$("#videoPreview"),audioPreview=$("#fileAudioPreview"),panel=$("#filePreviewPanel");
 if(!isVideo&&!file.type.startsWith("audio/")&&!/\.(mp3|m4a|aac|wav|flac|ogg|opus|webm)$/i.test(file.name)){
  $("#fileTranscribeBtn").disabled=true;panel.hidden=true;videoFile=null;
  video.pause();video.removeAttribute("src");video.load();video.hidden=true;if(video._vnnUrl){URL.revokeObjectURL(video._vnnUrl);video._vnnUrl=null}
  audioPreview.pause();audioPreview.removeAttribute("src");audioPreview.load();audioPreview.hidden=true;if(fileAudioUrl){URL.revokeObjectURL(fileAudioUrl);fileAudioUrl=null}
  discardPlaybackAudio();status("対応する音声・動画ファイルを選択してください");return;
 }
 if(isVideo){
  videoFile=file;resetTranscriptPlaybackSegments();discardPlaybackAudio();video.pause();video.hidden=false;video.controls=true;video.classList.add("video-preview");
  if(video._vnnUrl)URL.revokeObjectURL(video._vnnUrl);video._vnnUrl=URL.createObjectURL(file);video.src=video._vnnUrl;
  audioPreview.pause();audioPreview.removeAttribute("src");audioPreview.load();audioPreview.hidden=true;
  if(fileAudioUrl){URL.revokeObjectURL(fileAudioUrl);fileAudioUrl=null}
  panel.hidden=false;$("#filePreviewName").textContent=file.name;$("#filePreviewKind").textContent="動画";$("#fileTranscribeBtn").disabled=false;video.load();
  status("動画ファイルを選択しました。プレビュー下のボタンから文字起こしできます");return;
 }
 videoFile=null;video.pause();video.removeAttribute("src");video.load();video.hidden=true;
 if(video._vnnUrl){URL.revokeObjectURL(video._vnnUrl);video._vnnUrl=null}
 audioPreview.pause();if(fileAudioUrl)URL.revokeObjectURL(fileAudioUrl);fileAudioUrl=URL.createObjectURL(file);
 audioPreview.src=fileAudioUrl;audioPreview.hidden=false;panel.hidden=false;
 $("#filePreviewName").textContent=file.name;$("#filePreviewKind").textContent="音声";$("#fileTranscribeBtn").disabled=false;
 try{resetTranscriptPlaybackSegments();attachAudioBlob(file)}
 catch(error){console.error("Local audio open failed",error);$("#fileTranscribeBtn").disabled=true;status("音声ファイルを開けませんでした");return}
 let persistenceFailed=false;
 if(settings.saveAudio){
  try{await saveAudioLocally(file)}
  catch(error){persistenceFailed=true;console.warn("Selected audio could not be persisted; in-memory transcription remains available",error);status("音声は開けましたが端末保存に失敗しました。文字起こしは実行できます")}
 }
 if(!persistenceFailed&&!$("#fileTranscribeBtn").disabled)status("音声ファイルを選択しました。プレビュー下のボタンから文字起こしできます")
});
$("#downloadAudioBtn").addEventListener("click",()=>{if(!audioBlob)return;const a=document.createElement("a");a.href=audioUrl;a.download="voice-memo-"+new Date().toISOString().replace(/[:.]/g,"-")+".webm";a.click()});

$("#exportBtn").addEventListener("click",()=>{const blob=new Blob([textArea.value],{type:"text/plain;charset=utf-8"});const a=document.createElement("a");a.href=URL.createObjectURL(blob);a.download="transcription.txt";a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000)});
function loadHistory(){let list=[];try{list=JSON.parse(localStorage.getItem("voiceMemoHistory")||"[]")}catch{};historyEl.innerHTML="";if(!list.length){historyEl.innerHTML='<p class="hint">保存した履歴はここに表示されます。</p>';return}list.slice(0,30).forEach(item=>{const row=document.createElement("div");row.className="history-item";const label=document.createElement("span");label.textContent=item.date;const open=document.createElement("button");open.textContent="開く";open.onclick=()=>{const value=normalizeTranscriptText(item.text);if(transcriptTypingTimer)clearTimeout(transcriptTypingTimer);transcriptTypingTimer=0;transcriptQueue.length=0;resetTranscriptPlaybackSegments();transcriptLogicalLength=value.length;textArea.value=value;fitTranscriptArea();persistTranscript()};row.append(label,open);historyEl.append(row)})}
$("#saveBtn").addEventListener("click",()=>{const value=textArea.value.trim();if(!value){status("保存するテキストがありません");return}let list=[];try{list=JSON.parse(localStorage.getItem("voiceMemoHistory")||"[]")}catch{};list.unshift({date:new Date().toLocaleString("ja-JP"),text:value});localStorage.setItem("voiceMemoHistory",JSON.stringify(list.slice(0,30)));loadHistory();status("履歴に保存しました")});
$("#clearBtn").addEventListener("click",async()=>{if(!confirm("文字起こしテキストと録音データをクリアしますか？"))return;if(activeFileJob)await activeFileJob.cancelAndWait();if(transcriptPersistTimer){clearTimeout(transcriptPersistTimer);transcriptPersistTimer=0}if(transcriptTypingTimer){clearTimeout(transcriptTypingTimer);transcriptTypingTimer=0}transcriptQueue.length=0;transcriptLogicalLength=0;textArea.value="";fitTranscriptArea();resetTranscriptPlaybackSegments();flushTranscriptPersistence();discardPlaybackAudio();await clearAudioLocally();timerEl.textContent="00:00";status("待機中")});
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
$("#speakerDisplaySetting").addEventListener("change",e=>{settings.speakerDisplay=e.target.checked;persistSettings();if(settings.speakerDisplay)void reprocessMissingSpeakers()});
$("#insertPositionSetting").addEventListener("change",e=>{settings.insertPosition=e.target.value;persistSettings();status(settings.insertPosition==="top"?"新しい文を上に追加します":"新しい文を下に追加します")});
$("#transcriptModeSetting").addEventListener("change",e=>{settings.transcriptMode=e.target.value;persistSettings();applyTranscriptMode()});
["vadSensitivity","minSilence"].forEach(id=>$("#"+id).addEventListener("change",e=>{settings[id]=e.target.value;settingsDirty=true;persistSettings();status("認識パラメータは次回の録音開始時にエンジンを再初期化して適用します")}));
let playbackRequestId=0,chunkPlaybackEnd=null,playbackFrame=0,videoPlaybackConnected=false,videoPlaybackConnectionPromise=null;
const playToggle=$("#playToggle"),modeToggle=$("#modeToggle");
function setToggleState(button,active,label,svg){button.classList.toggle("is-active",active);button.setAttribute("aria-pressed",String(active));button.setAttribute("aria-label",label);button.title=label;button.innerHTML=svg}
const playbackIcon='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4Z"/><path d="M16 9a5 5 0 0 1 0 6M18.5 6.5a9 9 0 0 1 0 11"/></svg>';
const editIcon='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20h9"/><path d="m16.5 3.5 4 4L8 20l-5 1 1-5L16.5 3.5Z"/></svg>';
function applyPlaybackMode(){const active=!!settings.playbackMode;setToggleState(playToggle,active,active?"再生モードを終了":"再生モード",playbackIcon);document.body.classList.toggle("transcript-playback-mode",active);if(!active)stopChunkPlayback()}
function applyTranscriptMode(){const view=(settings.transcriptMode||"view")==="view";textArea.readOnly=view;setToggleState(modeToggle,!view,view?"編集モードに切替":"閲覧モードに切替",editIcon);document.body.classList.toggle("transcript-view-mode",view)}
modeToggle.addEventListener("click",()=>{settings.transcriptMode=(settings.transcriptMode||"view")==="view"?"edit":"view";persistSettings();applyTranscriptMode()});
playToggle.addEventListener("click",()=>{settings.playbackMode=!settings.playbackMode;persistSettings();applyPlaybackMode()});
applyTranscriptMode();applyPlaybackMode();
function isPlayableSegment(segment){
 const textStart=Number(segment?.start),textEnd=Number(segment?.end),start=Number(segment?.t0),end=Number(segment?.t1);
 return Number.isFinite(textStart)&&Number.isFinite(textEnd)&&textEnd>textStart&&Number.isFinite(start)&&Number.isFinite(end)&&start>=0&&end>start;
}
function updatePlaybackCursor(){const media=getPlaybackMedia();playToggle.classList.toggle("is-playing",!!media&&!media.paused)}
function stopChunkPlayback(){
 playbackRequestId++;chunkPlaybackEnd=null;
 for(const media of [audioEl,$("#videoPreview")])if(media&&!media.paused)media.pause();
 if(playbackFrame)cancelAnimationFrame(playbackFrame);
 playbackFrame=0;
 updatePlaybackCursor();
}
async function ensureVideoPlaybackOutput(){
 if(!videoSourceNode||!audioContext||audioContext.state==="closed")return;
 if(workletNode&&sourceNode===videoSourceNode)return;
 if(videoPlaybackConnected)return;
 if(videoPlaybackConnectionPromise)return videoPlaybackConnectionPromise;
 videoPlaybackConnectionPromise=(async()=>{
  if(audioContext.state==="suspended")await audioContext.resume();
  if(workletNode&&sourceNode===videoSourceNode)return;
  if(!videoPlaybackConnected){videoSourceNode.connect(audioContext.destination);videoPlaybackConnected=true}
 })();
 try{await videoPlaybackConnectionPromise}
 finally{videoPlaybackConnectionPromise=null}
}
function getPlaybackMedia(){return audioBlob?audioEl:(videoFile?$("#videoPreview"):null)}
function updatePlaybackAvailability(){
 const hasMedia=!!getPlaybackMedia(),hasSegments=transcriptSegments.some(isPlayableSegment);
 playToggle.hidden=!hasMedia;
 $(".transcript").classList.toggle("has-playback",hasMedia&&hasSegments);
 playToggle.disabled=!hasMedia||!hasSegments;
 if(!hasSegments&&settings.playbackMode){settings.playbackMode=false;persistSettings();applyPlaybackMode()}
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
function findTranscriptSegmentAtPosition(position){
 const point=Number(position)||0,valid=transcriptSegments.filter(isPlayableSegment);
 if(!valid.length)return null;
 for(const segment of valid){const start=Number(segment.start),end=Number(segment.end);if(point>=start&&point<end)return segment}
 return null;
}
function finishChunkPlaybackIfNeeded(media=getPlaybackMedia()){
 if(!media||chunkPlaybackEnd==null||media.currentTime<chunkPlaybackEnd-0.025)return false;
 chunkPlaybackEnd=null;media.pause();updatePlaybackCursor();return true;
}
function animatePlaybackCursor(){
 const media=getPlaybackMedia();finishChunkPlaybackIfNeeded(media);updatePlaybackCursor();
 if(media&&!media.paused&&!media.ended)playbackFrame=requestAnimationFrame(animatePlaybackCursor);else playbackFrame=0;
}
async function playTappedChunk(position){
 const requestId=++playbackRequestId,media=getPlaybackMedia(),segment=media?findTranscriptSegmentAtPosition(position):null;
 if(!segment){
  chunkPlaybackEnd=null;if(media&&!media.paused)media.pause();updatePlaybackCursor();return;
 }
 const start=Number(segment.t0),end=Number(segment.t1);
 chunkPlaybackEnd=end;
 try{
  if(requestId!==playbackRequestId)return;
  if(!media.paused)media.pause();
  if(Math.abs(media.currentTime-start)>0.03)await waitForMediaSeek(media,start);
  if(requestId!==playbackRequestId)return;
  if(media.id==="videoPreview")await ensureVideoPlaybackOutput();
  await media.play();
  if(requestId!==playbackRequestId){media.pause();return}
 }catch(error){
  if(requestId!==playbackRequestId)return;
  chunkPlaybackEnd=null;
  const hint=error.name==="NotAllowedError"?"再生モード中にテキストをタップして再生してください":(error.message||"再生エラー");
  status("チャンクを再生できません: "+hint);console.error("Chunk playback failed",error);updatePlaybackCursor();
 }
}
textArea.addEventListener("click",event=>{if(!settings.playbackMode||!getPlaybackMedia()||!transcriptSegments.some(isPlayableSegment))return;const position=textArea.selectionStart??0;void playTappedChunk(position)});
for(const media of [audioEl,$("#videoPreview")]){
 media.addEventListener("timeupdate",()=>{finishChunkPlaybackIfNeeded(media);updatePlaybackCursor()});
 media.addEventListener("play",()=>{if(media.id==="videoPreview")void ensureVideoPlaybackOutput().catch(error=>{console.warn("Video playback audio routing failed",error);status("動画音声を再生できません: "+error.message)});updatePlaybackCursor();if(!playbackFrame)playbackFrame=requestAnimationFrame(animatePlaybackCursor)});
 media.addEventListener("pause",()=>{updatePlaybackCursor();if(playbackFrame)cancelAnimationFrame(playbackFrame);playbackFrame=0});
 media.addEventListener("ended",()=>{chunkPlaybackEnd=null;updatePlaybackCursor()});
 media.addEventListener("error",()=>{if((media===audioEl&&audioBlob)||(media.id==="videoPreview"&&videoFile)){chunkPlaybackEnd=null;status("メディアファイルを読み込めませんでした");updatePlaybackCursor()}});
}

textArea.addEventListener("input",()=>{if(!internalTranscriptUpdate){if(transcriptTypingTimer)clearTimeout(transcriptTypingTimer);transcriptTypingTimer=0;transcriptQueue.length=0;transcriptLogicalLength=textArea.value.length;resetTranscriptPlaybackSegments()}fitTranscriptArea();persistTranscript()});
const dictionaryInput=$("#dictionaryEntries");
dictionaryInput.addEventListener("blur",()=>{dictionaryInput.value=normalizeDictionaryInput(dictionaryInput.value)});
function extractJapaneseNounCandidates(source){
 if(typeof Intl.Segmenter!=="function")return {error:"このブラウザは日本語の単語分割に対応していません",items:[]};
 const segmenter=new Intl.Segmenter("ja",{granularity:"word"});
 const stopwords=new Set(["これ","それ","あれ","ここ","そこ","ため","こと","もの","ところ","よう","さん","今回","場合","以上","以下","こちら","それぞれ","自分","一つ","二つ"]);
 const counts=new Map();
 for(const part of segmenter.segment(String(source||""))){
  const token=part.segment.trim();
  if(!part.isWordLike||token.length<2||stopwords.has(token))continue;
  if(!/[一-龯々〆ヵヶァ-ヺー]/u.test(token))continue;
  if(/^[ァ-ヺー]+$/u.test(token)&&[...token].length<3)continue;
  if(/^[0-9０-９]+$/u.test(token))continue;
  if(/^[ぁ-ゖ]+$/u.test(token))continue;
  counts.set(token,(counts.get(token)||0)+1);
 }
 return {items:[...counts].map(([word,count])=>({word,count})).sort((a,b)=>b.count-a.count||a.word.localeCompare(b.word,"ja"))};
}
const nounCandidatesRoot=$("#dictionaryNounCandidates");
$("#dictionaryExtractNouns").addEventListener("click",()=>{
 const result=extractJapaneseNounCandidates(textArea.value);
 if(result.error){$("#dictionaryImportStatus").textContent=result.error;return}
 const existing=new Set(settings.dictionary.map(item=>item.word));
 const candidates=result.items.filter(item=>!existing.has(item.word));
 nounCandidatesRoot.hidden=false;nounCandidatesRoot.replaceChildren();
 if(!candidates.length){nounCandidatesRoot.textContent="新しく登録できる名詞候補はありません";$("#dictionaryImportStatus").textContent="抽出候補 "+result.items.length+" 件、未登録候補 0 件";return}
 const list=document.createElement("div");list.className="dictionary-noun-list";
 candidates.forEach((item,index)=>{
  const label=document.createElement("label");label.className="dictionary-noun-option";
  const checkbox=document.createElement("input");checkbox.type="checkbox";checkbox.checked=true;checkbox.value=item.word;checkbox.id="nounCandidate"+index;
  const text=document.createElement("span");text.textContent=item.word+"（"+item.count+"回）";
  label.append(checkbox,text);list.append(label);
 });
 const register=document.createElement("button");register.type="button";register.className="dictionary-noun-register";register.textContent="選択した候補を辞書に登録";
 register.addEventListener("click",()=>{
  const selected=[...list.querySelectorAll("input:checked")].map(input=>input.value);
  const known=new Set(settings.dictionary.map(item=>item.word));
  const added=selected.filter(word=>!known.has(word)).map(word=>({word,reading:"",variants:[]}));
  if(added.length){settings.dictionary.push(...added);persistSettings();markDictionaryChanged();renderSettingsListsOnce()}
  $("#dictionaryImportStatus").textContent=added.length+"件を辞書に登録しました。読みは登録済み辞書から編集できます。";
  nounCandidatesRoot.hidden=true;nounCandidatesRoot.replaceChildren();
 });
 nounCandidatesRoot.append(list,register);
 $("#dictionaryImportStatus").textContent="名詞候補 "+result.items.length+" 件、未登録候補 "+candidates.length+" 件。候補を確認してください。";
});
$("#dictionaryAdd").addEventListener("click",()=>{
 const input=dictionaryInput,statusEl=$("#dictionaryImportStatus");
 const lines=input.value.split(/\r?\n/);const accepted=[],errors=[],rejected=[],seen=new Set(settings.dictionary.map(item=>item.word));
 lines.forEach((line,index)=>{
  if(!line.trim())return;
  const parsed=parseDictionaryLine(line);
  if(parsed.error){errors.push((index+1)+"行目："+parsed.error);rejected.push(line);return}
  if(seen.has(parsed.item.word)){errors.push((index+1)+"行目："+parsed.item.word+" は登録済みです");rejected.push(line);return}
  seen.add(parsed.item.word);accepted.push(parsed.item);
 });
 if(accepted.length){settings.dictionary.push(...accepted);persistSettings();markDictionaryChanged();renderSettingsListsOnce()}
 input.value=rejected.join("\n");
 statusEl.textContent=accepted.length+"件を登録しました"+(errors.length?"。未登録行は入力欄に残しました："+errors.join(" / "):"。");
});


function renderSpeakerProfiles(){const root=$("#speakerList");if(!root)return;root.innerHTML="";const select=$("#speakerAssignSelect");if(select){select.innerHTML="";const first=document.createElement("option");first.value="";first.textContent="割当先を選択";select.append(first)}speakerProfiles.forEach(p=>{const row=document.createElement("div"),label=document.createElement("span"),rename=document.createElement("button"),remove=document.createElement("button");row.className="list-item";label.textContent=p.name+" ("+p.id+") · "+p.samples+" サンプル";if(select){const option=document.createElement("option");option.value=p.id;option.textContent=p.name+" ("+p.id+")";select.append(option)}rename.textContent="名称変更";rename.onclick=()=>{const n=prompt("新しい話者名",p.name);if(n&&n.trim())asrWorker?.postMessage({type:"speaker-rename",id:p.id,name:n.trim()})};remove.textContent="削除";remove.onclick=()=>{if(confirm(p.name+" の声紋を削除しますか？"))asrWorker?.postMessage({type:"speaker-delete",id:p.id})};row.append(label,rename,remove);root.append(row)})}
$("#speakerAdd").addEventListener("click",()=>{const name=$("#speakerInput").value.trim();if(!name)return;if(!asrReady||enrollmentSamples<8000){status("対象者が単独で話している状態で2秒以上録音してから登録してください");return}const samples=new Float32Array(enrollmentSamples);let offset=0;for(const part of enrollmentChunks){samples.set(part,offset);offset+=part.length}const id="person-"+Date.now();asrWorker.postMessage({type:"speaker-enroll",id,name,samples},[samples.buffer]);$("#speakerInput").value="";status("声紋を登録しています…")});
$("#speakerInput").addEventListener("keydown",e=>{if(e.key==="Enter")$("#speakerAdd").click()});
$("#speakerSave").addEventListener("click",()=>asrWorker?.postMessage({type:"speaker-save"}));
$("#speakerRelabel").addEventListener("click",()=>asrWorker?.postMessage({type:"speaker-relabel"}));
$("#speakerAssignBtn").addEventListener("click",()=>{const id=$("#speakerAssignSelect").value;const {start,end}=selectedTranscriptRange;if(!id){status("割当先の話者を選択してください");return}if(start===end){status("閲覧画面で対象の発話テキストを範囲選択してください");return}const targets=transcriptSegments.filter(x=>start<x.end&&end>x.start&&isPlayableSegment(x));if(!targets.length){status("選択範囲に対応する発話区間がありません");return}const profile=speakerProfiles.find(x=>x.id===id);for(const seg of targets)asrWorker?.postMessage({type:"speaker-label",t0:seg.t0,t1:seg.t1,id,name:profile?.name||""});status(targets.length+"件の発話に話者を割り当てています…");closeSettings()});

function srtTimestamp(seconds){
 const ms=Math.max(0,Math.round((Number(seconds)||0)*1000)),h=Math.floor(ms/3600000),m=Math.floor(ms%3600000/60000),s=Math.floor(ms%60000/1000),millis=ms%1000;
 return [String(h).padStart(2,"0"),String(m).padStart(2,"0"),String(s).padStart(2,"0")].join(":")+","+String(millis).padStart(3,"0");
}
function buildSrt(){
 const entries=transcriptSegments.filter(s=>Number.isFinite(Number(s.t0))&&Number.isFinite(Number(s.t1))&&s.end>s.start).sort((a,b)=>a.t0-b.t0);
 return entries.map((s,i)=>{const text=textArea.value.slice(s.start,s.end).trim();return text?(i+1)+"\n"+srtTimestamp(s.t0)+" --> "+srtTimestamp(Math.max(s.t0,s.t1))+"\n"+(s.speakerName||s.speaker?((s.speakerName||s.speaker)+": "):"")+text:""}).filter(Boolean).join("\n\n");
}
function downloadShareFile(file){
 const url=URL.createObjectURL(file),link=document.createElement("a");link.href=url;link.download=file.name;link.click();setTimeout(()=>URL.revokeObjectURL(url),30000);
}
$("#shareBtn").addEventListener("click",()=>{
 if(!textArea.value.trim()&&!audioBlob&&!videoFile){status("共有する内容がありません");return}
 const available={txt:!!textArea.value.trim(),srt:transcriptSegments.some(s=>Number.isFinite(Number(s.t0))&&Number.isFinite(Number(s.t1))&&s.end>s.start),audio:!!audioBlob,video:!!videoFile,other:true};
 document.querySelectorAll("[data-share-kind]").forEach(input=>{input.disabled=!available[input.dataset.shareKind];if(input.disabled)input.checked=false;input.closest("label").style.opacity=input.disabled?".4":"1"});
 $("#shareDialog").classList.add("open");
});
$("#shareCancel").addEventListener("click",()=>$("#shareDialog").classList.remove("open"));
$("#shareConfirm").addEventListener("click",async()=>{
 const selected=[...document.querySelectorAll("[data-share-kind]:checked")].map(el=>el.dataset.shareKind);
 if(!selected.length){status("共有する項目を選択してください");return}
 const transcript=textArea.value.trim(),files=[];
 for(const kind of selected){
  if(kind==="txt"&&transcript)files.push(new File([transcript],"transcription.txt",{type:"text/plain;charset=utf-8"}));
  if(kind==="srt"){const srt=buildSrt();if(srt)files.push(new File([srt],"transcription.srt",{type:"application/x-subrip;charset=utf-8"}));else status("SRT用のタイムスタンプ付き発話がありません")}
  if(kind==="audio"&&audioBlob)files.push(new File([audioBlob],"recording."+((audioBlob.type.split("/")[1]||"webm").split(";")[0]),{type:audioBlob.type||"audio/webm"}));
  if(kind==="video"&&videoFile)files.push(videoFile);
  if(kind==="other")files.push(new File([JSON.stringify({version:appVersion.textContent,transcript,segments:transcriptSegments,settings:{timestamps:settings.timestamps,speakerDisplay:settings.speakerDisplay}},null,2)],"transcription-data.json",{type:"application/json;charset=utf-8"}));
 }
 if(!files.length){status("選択した形式のデータがありません");return}
 $("#shareDialog").classList.remove("open");
 if(typeof navigator.share==="function"&&typeof navigator.canShare==="function"&&navigator.canShare({files})){
  try{await navigator.share({title:"文字起こしアプリ v"+appVersion.textContent,files});status("選択したファイルを共有しました");return}
  catch(error){if(error.name==="AbortError")return;console.warn("Native file sharing failed",error)}
 }
 files.forEach(downloadShareFile);status("この端末では一括共有できないため、選択したファイルを保存しました");
});
