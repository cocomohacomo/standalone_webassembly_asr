/* File transcription primitives. Kept independent from UI and ASR/WASM implementation. */
(function (root) {
  "use strict";
  class PcmAckTransport {
    constructor({ timeoutMs = 60000, firstSequence = 1000000000 } = {}) { this.timeoutMs=timeoutMs; this.nextSequence=firstSequence; this.pending=new Map(); }
    send(worker,samples,{signal}={}) {
      if(!worker||typeof worker.postMessage!=="function")return Promise.reject(new Error("ASR Worker is unavailable"));
      if(signal?.aborted)return Promise.reject(this.abortError());
      const sequence=this.nextSequence++;
      return new Promise((resolve,reject)=>{
        const entry={resolve,reject,timer:0,signal,abort:null};
        entry.settle=error=>{if(this.pending.get(sequence)!==entry)return;this.pending.delete(sequence);clearTimeout(entry.timer);if(entry.signal&&entry.abort)entry.signal.removeEventListener("abort",entry.abort);error?reject(error):resolve();};
        entry.timer=setTimeout(()=>entry.settle(new Error("ASR PCM batch acknowledgement timed out")),this.timeoutMs);
        if(signal){entry.abort=()=>entry.settle(this.abortError());signal.addEventListener("abort",entry.abort,{once:true});}
        this.pending.set(sequence,entry);
        try{worker.postMessage({type:"audio",samples,sequence},[samples.buffer]);}catch(error){entry.settle(error);}
      });
    }
    ack(sequence){const entry=this.pending.get(sequence);if(!entry)return false;entry.settle();return true;}
    reject(sequence,error){const entry=this.pending.get(sequence);if(!entry)return false;entry.settle(error instanceof Error?error:new Error(String(error||"ASR PCM failed")));return true;}
    failAll(error=new Error("ASR Worker stopped")){const failure=error instanceof Error?error:new Error(String(error));for(const entry of [...this.pending.values()])entry.settle(failure);}
    abortError(){const error=new Error("File transcription was cancelled");error.name="AbortError";return error;}
    get pendingCount(){return this.pending.size;}
  }
  class FileJob {
    constructor({onCancel}={}){this.id="file-"+Date.now().toString(36)+"-"+Math.random().toString(36).slice(2);this.controller=new AbortController();this.signal=this.controller.signal;this.state="preparing";this.cancelled=false;this.finished=false;this.submittedPcm=0;this.onCancel=onCancel;this.cleanups=[];this.disposed=false;this.disposing=null;this.startedAt=performance.now();this.processingStartedAt=0;this.metrics={decodeMs:0,libraryFileMs:0,libraryWorkerMs:0,libraryDispatchOverheadMs:0,libraryInputWriteMs:0,libraryReaderOpenMs:0,libraryReaderReadMs:0,libraryPcmCopyMs:0,libraryPcmPushMs:0,libraryResampleMs:0,libraryYieldMs:0,libraryFlushMs:0,libraryWorkerOtherMs:0,libraryReaderReadCalls:0,libraryAudioReaderBlockFrames:0,libraryPcmPushCalls:0,libraryPcmPushSampleCount:0,libraryPcmPushSamples:0,libraryPcmPushMeanMs:0,libraryPcmPushP50Ms:0,libraryPcmPushP95Ms:0,libraryPcmPushMaxMs:0,libraryAsrEventCount:0,libraryAsrEventBridgeMs:0,libraryAsrEventBridgeMaxMs:0,libraryAsrEventCountsByType:null,libraryDiarizationMs:0,libraryPunctuationMs:0,libraryAudioSec:0,pcmAckWaitMs:0,asrMs:0,flushMs:0,totalElapsedMs:0,processingMs:0,rtf:null,maxQueue:0,peakMemoryBytes:null,estimatedDecodedBytes:0,mediaDurationSeconds:null,submittedPcm:0,engineStats:null,audioReaderFormat:null,audioSourceSampleRate:null,audioSourceChannels:null,lostHeadSec:0};this.done=new Promise(resolve=>{this.resolveDone=resolve;});}
    setState(next){const allowed={preparing:["streaming","flushing","completed","failed","cancelled"],streaming:["flushing","completed","failed","cancelled"],flushing:["completed","failed","cancelled"],completed:[],failed:[],cancelled:[]};if(this.state===next)return;if(!allowed[this.state]?.includes(next))throw new Error("Invalid file job transition: "+this.state+" -> "+next);this.state=next;}
    assertActive(){if(this.signal.aborted||this.state==="failed"||this.state==="cancelled"||this.state==="completed"){const error=this.signal.reason instanceof Error?this.signal.reason:new Error(this.state==="failed"?"File transcription failed":"File transcription was cancelled");error.name=this.state==="failed"?"Error":"AbortError";throw error;}}
    startProcessing(){if(!this.processingStartedAt)this.processingStartedAt=performance.now();this.sampleMemory();}
    setMediaDuration(seconds){const value=Number(seconds);if(Number.isFinite(value)&&value>0)this.metrics.mediaDurationSeconds=value;}
    setMemoryEstimate(bytes){const value=Number(bytes);if(Number.isFinite(value)&&value>=0)this.metrics.estimatedDecodedBytes=Math.max(this.metrics.estimatedDecodedBytes,value);}
    recordStage(key,ms){if(Object.prototype.hasOwnProperty.call(this.metrics,key)&&Number.isFinite(ms)&&ms>=0)this.metrics[key]+=ms;}
    recordPcmAckWait(ms){this.recordStage("pcmAckWaitMs",ms);}
    recordAsr(ms){this.recordStage("asrMs",ms);}
    observeQueue(count){if(Number.isFinite(count))this.metrics.maxQueue=Math.max(this.metrics.maxQueue,Math.max(0,count));this.sampleMemory();}
    sampleMemory(){const used=performance.memory?.usedJSHeapSize;if(Number.isFinite(used))this.metrics.peakMemoryBytes=Math.max(this.metrics.peakMemoryBytes||0,used);}
    markPcmSubmitted(){this.assertActive();if(this.state==="preparing")this.setState("streaming");if(this.state!=="streaming")throw new Error("Cannot submit PCM while file job is "+this.state);this.submittedPcm++;this.metrics.submittedPcm=this.submittedPcm;}
    beginFlush(){if(this.state==="preparing"||this.state==="streaming")this.setState("flushing");else if(this.state!=="flushing")throw new Error("Cannot flush file job while it is "+this.state);}
    defer(cleanup){if(typeof cleanup!=="function")return;if(this.disposed){Promise.resolve().then(cleanup).catch(error=>console.warn("Late file resource cleanup failed",error));return;}this.cleanups.push(cleanup);}
    async dispose(){if(this.disposing)return this.disposing;this.disposed=true;this.disposing=(async()=>{for(const cleanup of this.cleanups.splice(0).reverse()){try{await cleanup();}catch(error){console.warn("File resource cleanup failed",error);}}})();return this.disposing;}
    stopWith(error,state){if(this.finished||["completed","failed","cancelled"].includes(this.state))return;this.state=state;this.cancelled=state==="cancelled";this.controller.abort(error);try{this.onCancel?.(error);}catch(hookError){console.warn("File job stop hook failed",hookError);}}
    cancel(){if(this.state==="completed"||this.state==="failed"||this.state==="cancelled")return;const error=new Error("File transcription was cancelled");error.name="AbortError";this.stopWith(error,"cancelled");}
    fail(error){if(this.state==="completed"||this.state==="failed"||this.state==="cancelled")return;this.stopWith(error instanceof Error?error:new Error(String(error||"File transcription failed")),"failed");}
    complete(){if(this.state!=="completed")this.setState("completed");}
    get terminal(){return ["completed","failed","cancelled"].includes(this.state);}
    async cancelAndWait(){this.cancel();await this.done;}
    async finish({deferDone=false}={}){if(this.finished)return;await this.dispose();if(!["completed","failed","cancelled"].includes(this.state))this.fail(new Error("File job finished without a terminal result"));const endedAt=performance.now();this.metrics.totalElapsedMs=Math.max(0,endedAt-this.startedAt);this.metrics.processingMs=this.processingStartedAt?Math.max(0,endedAt-this.processingStartedAt):0;this.metrics.rtf=this.metrics.mediaDurationSeconds?this.metrics.processingMs/(this.metrics.mediaDurationSeconds*1000):null;this.metrics.submittedPcm=this.submittedPcm;this.sampleMemory();const result={jobId:this.id,state:this.state,...this.metrics};globalThis.__lastFileMetrics=result;console.info("FILE_TRANSCRIPTION_METRICS",result);this.finished=true;if(!deferDone)this.finalize();}
    finalize(){if(this.finished)this.resolveDone();}
  }
  class MediaTimeline {
    constructor(){this.segments=[];}
    reset(){this.segments.length=0;}
    append(segment){if(!segment||!Number.isFinite(segment.pcmStart)||!Number.isFinite(segment.pcmEnd)||!Number.isFinite(segment.mediaStart)||!Number.isFinite(segment.mediaEnd)||segment.pcmEnd<segment.pcmStart)return;this.segments.push(segment);}
    map(value){
      const time=Number(value),items=this.segments;if(!Number.isFinite(time)||!items.length)return value;
      let low=0,high=items.length-1,found=-1;
      while(low<=high){const mid=(low+high)>>>1,item=items[mid];if(time<item.pcmStart-0.02)high=mid-1;else if(time>item.pcmEnd+0.02)low=mid+1;else{found=mid;break;}}
      const segment=items[found>=0?found:(time<items[0].pcmStart?0:items.length-1)],span=segment.pcmEnd-segment.pcmStart;
      if(span<=0)return segment.mediaStart;
      const ratio=Math.max(0,Math.min(1,(time-segment.pcmStart)/span));return segment.mediaStart+ratio*(segment.mediaEnd-segment.mediaStart);
    }
    get length(){return this.segments.length;}
  }
  root.VnnFilePipeline=Object.freeze({PcmAckTransport,FileJob,MediaTimeline});
})(globalThis);
