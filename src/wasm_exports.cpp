#include <emscripten.h>
#include <stdint.h>
#include <string>
#include <vector>
#include <memory>
#include <mutex>
#include "sherpa_embed_asr/asr_c_api.h"
#include "sherpa_embed_asr/diarization.hpp"

#ifndef WASM_ASR_THREADS_ENABLED
#define WASM_ASR_THREADS_ENABLED 0
#endif

#if WASM_ASR_THREADS_ENABLED
// ONNX Runtime's Emscripten pthread session path disables per-session
// threadpools and requires an Env created with global threadpools. The
// threaded WASM archive exposes OrtInit for that environment setup.
extern "C" int OrtInit(int num_threads, int logging_level);
namespace {
std::once_flag g_ort_env_once;
int g_ort_env_status = 0;
void EnsureOrtGlobalEnvironment(int num_threads) {
  std::call_once(g_ort_env_once, [num_threads] {
    // ORT_LOGGING_LEVEL_WARNING == 2.
    g_ort_env_status = OrtInit(num_threads, 2);
  });
}
}
#endif

EM_JS(void, wasm_emit_asr_event,
      (int type, const char* text, const char* speaker, double t0, double t1,
       const char* other, const char* status, const char* assignment,
       const char* name, double confidence, int overlapped, int turn_index,
       int speaker_count, double lost_head_sec), {
  if (Module.onAsrEvent) Module.onAsrEvent({
    type, text: text ? UTF8ToString(text) : "",
    speaker: speaker ? UTF8ToString(speaker) : "", t0, t1,
    otherSpeaker: other ? UTF8ToString(other) : "",
    speakerStatus: status ? UTF8ToString(status) : "",
    speakerAssignment: assignment ? UTF8ToString(assignment) : "",
    speakerName: name ? UTF8ToString(name) : "",
    speakerConfidence: confidence, overlapped: !!overlapped,
    turnIndex: turn_index, speakerCount: speaker_count, lostHeadSec: lost_head_sec
  });
});

namespace {
AsrEngine* g_engine = nullptr;
AsrAudioReader* g_audio_reader = nullptr;
std::unique_ptr<sherpa_embed_asr::OnlineSpeakerClusterer> g_speaker_batch;
std::string g_last_error, g_options_dump, g_json;
void OnAsrEvent(const AsrEvent* e, void*) {
  if (!e) return;
  wasm_emit_asr_event(static_cast<int>(e->type), e->text, e->spk_id,
    e->t0_sec, e->t1_sec, e->other_spk_id, e->speaker_status,
    e->speaker_assignment, e->speaker_name, e->speaker_confidence,
    e->overlapped, e->turn_index, e->speaker_count, e->lost_head_sec);
}
std::string JsonEscape(const std::string& value) {
  std::string out;
  out.reserve(value.size() + 8);
  for (unsigned char ch : value) {
    switch (ch) {
      case '"': out += "\\\""; break;
      case '\\': out += "\\\\"; break;
      case '\n': out += "\\n"; break;
      case '\r': out += "\\r"; break;
      case '\t': out += "\\t"; break;
      default:
        if (ch < 0x20) {
          const char* hex = "0123456789abcdef";
          out += "\\u00";
          out += hex[ch >> 4];
          out += hex[ch & 15];
        } else {
          out += static_cast<char>(ch);
        }
    }
  }
  return out;
}
const char* EngineError() { return g_engine ? asr_engine_last_error(g_engine) : nullptr; }
int EngineResult(int rc,const char* fallback) {
  if(rc<0) { const char* e=EngineError(); g_last_error=(e&&*e)?e:fallback; }
  else g_last_error.clear();
  return rc;
}
const char* ReadJson(int (*fn)(const AsrEngine*, char*, int32_t)) {
  std::vector<char> b(262144, '\0');
  int n=fn(g_engine,b.data(),static_cast<int32_t>(b.size()));
  if(n<0){const char* e=EngineError();g_last_error=(e&&*e)?e:"speaker API failed";g_json="";return g_json.c_str();}
  g_last_error.clear();g_json.assign(b.data()); return g_json.c_str();
}
}
namespace {
void InitWasmAsrConfig(AsrConfig& c,const char* model_dir=nullptr,const char* vad=nullptr,
 const char* tokens=nullptr,const char* encoder=nullptr,const char* decoder=nullptr,const char* joiner=nullptr,int32_t num_threads=1) {
 asr_config_init_defaults(&c);
 c.num_threads_asr = (num_threads >= 1 && num_threads <= 4) ? num_threads : 1;
 if(model_dir)c.model_dir=model_dir;
 if(vad)c.vad_model_path=vad;
 if(tokens)c.tokens_path=tokens;
 if(encoder)c.encoder_path=encoder;
 if(decoder)c.decoder_path=decoder;
 if(joiner)c.joiner_path=joiner;
 c.sample_rate=16000;c.enable_diarization=1;c.polish_level=ASR_POLISH_OFF;
}
std::string BuildWasmAsrOptions(const char* options) {
 std::string value="parallel_workers=1;correction_suggest=0;seibunka=0;continuous_time=0;diarization_backend=native;diarization_asr_parallel=1;turn_commit_interval_sec=0.5;voiceprint_policy=strict;voiceprint_pin_identified=1;voiceprint_link_unverified=1;voiceprint_create_store=1";
 if(options&&*options){value+=";";value+=options;}
 return value;
}
}
extern "C" {
EMSCRIPTEN_KEEPALIVE const char* wasm_asr_options_dump(const char* options,int32_t num_threads) {
 AsrConfig c;InitWasmAsrConfig(c,nullptr,nullptr,nullptr,nullptr,nullptr,nullptr,num_threads);
 const std::string o=BuildWasmAsrOptions(options);
 std::vector<char>b(65536,'\0');
 int rc=asr_options_dump(&c,o.c_str(),b.data(),static_cast<int32_t>(b.size()));
 g_options_dump=rc<0?std::string("{\"error\":\"")+b.data()+"\"}":b.data();
 return g_options_dump.c_str();
}
EMSCRIPTEN_KEEPALIVE int wasm_asr_threading_enabled(void){return WASM_ASR_THREADS_ENABLED;}

EMSCRIPTEN_KEEPALIVE int wasm_asr_create(const char* model_dir,const char* vad,
 const char* tokens,const char* encoder,const char* decoder,const char* joiner,const char* options,int32_t num_threads) {
#if WASM_ASR_THREADS_ENABLED
 EnsureOrtGlobalEnvironment((num_threads >= 1 && num_threads <= 4) ? num_threads : 1);
 if (g_ort_env_status != 0) {
   g_last_error = "ONNX Runtime global threadpool environment initialization failed: " + std::to_string(g_ort_env_status);
   return -1;
 }
#endif
 if(g_engine){asr_engine_destroy(g_engine);g_engine=nullptr;}
 AsrConfig c;InitWasmAsrConfig(c,model_dir,vad,tokens,encoder,decoder,joiner,num_threads);
 const std::string o=BuildWasmAsrOptions(options);
 g_engine=asr_engine_create_ex(&c,o.c_str()); if(!g_engine||!asr_engine_is_ready(g_engine)){const char*e=EngineError();g_last_error=e?e:"ASR engine initialization failed";if(g_engine){asr_engine_destroy(g_engine);g_engine=nullptr;}return -1;}
 asr_engine_set_callback(g_engine,OnAsrEvent,nullptr);g_last_error.clear();return 0;
}
EMSCRIPTEN_KEEPALIVE int wasm_asr_push_pcm(const float*s,int32_t n){if(!g_engine){g_last_error="ASR engine is not initialized";return -1;}int rc=asr_engine_push_pcm(g_engine,s,n);if(rc!=0){const char*e=EngineError();g_last_error=(e&&*e)?e:"push_pcm failed";return rc;}g_last_error.clear();return 0;}
EMSCRIPTEN_KEEPALIVE int wasm_asr_flush(void){if(!g_engine){g_last_error="ASR engine is not initialized";return -1;}int rc=asr_engine_flush(g_engine);if(rc!=0){const char*e=EngineError();g_last_error=(e&&*e)?e:"flush failed";return rc;}g_last_error.clear();return 0;}
EMSCRIPTEN_KEEPALIVE void wasm_asr_destroy(void){if(g_audio_reader){asr_audio_reader_close(g_audio_reader);g_audio_reader=nullptr;}if(g_engine){asr_engine_destroy(g_engine);g_engine=nullptr;}g_last_error.clear();}
EMSCRIPTEN_KEEPALIVE const char* wasm_asr_last_error(void){
  if (!g_last_error.empty()) return g_last_error.c_str();
  return g_engine ? EngineError() : "";
}
EMSCRIPTEN_KEEPALIVE const char* wasm_asr_speaker_batch_last_error(void){return g_last_error.c_str();}
EMSCRIPTEN_KEEPALIVE int wasm_asr_speaker_batch_create(const char* embedding_model,const char* trunk_model,const char* head_model,int32_t expected_speakers) {
  g_speaker_batch.reset();
  g_last_error.clear();
  if (!embedding_model || !*embedding_model) { g_last_error="speaker embedding model path is empty"; return -1; }
  sherpa_embed_asr::DiarizationOptions opt;  opt.sample_rate=16000; opt.embedding_model=embedding_model;
  // Prefer the split CAM++ trunk/head path. Keep the unsplit model as the
  // library's explicit fallback if either split asset cannot be loaded.
  opt.embed_backend="trunk";
  opt.trunk_model=trunk_model?trunk_model:"";
  opt.head_model=head_model?head_model:"";
  opt.embed_trunk_share=true;
  if(expected_speakers>0)opt.expected_speakers=expected_speakers;
  opt.segmentation_model.clear();
  opt.seg_overlap=false; opt.seg_aizuchi=false; opt.change_detection=false;
  g_speaker_batch=std::make_unique<sherpa_embed_asr::OnlineSpeakerClusterer>(opt);
  std::string warning;
  const bool all_models_loaded=g_speaker_batch->LoadModels(&warning);
  // A missing split pair is recoverable: LoadModels() also attempts the
  // unsplit sherpa-onnx extractor. Fail only when neither backend is ready.
  if (!g_speaker_batch->EmbeddingLoaded()) {
    g_last_error=warning.empty()?"speaker embedding model unavailable":warning;
    g_speaker_batch.reset(); return -1;
  }
  g_last_error=(!all_models_loaded && !warning.empty())?warning:"";
  return 0;
}
EMSCRIPTEN_KEEPALIVE const char* wasm_asr_speaker_batch_add(const float* samples,int32_t n,double t0) {
  g_last_error.clear();
  if(!g_speaker_batch || !samples || n<=0) { g_last_error="speaker batch is not initialized or audio is empty"; return "{}"; }
  auto pieces=g_speaker_batch->LabelSegment(samples,n,t0);
  std::string speaker; int32_t best=0;
  for(const auto& piece:pieces) { const int32_t duration=piece.end-piece.start;
    if(!piece.speaker.empty() && duration>best) { best=duration; speaker=piece.speaker; } }
  g_json="{\"speaker\":\""+JsonEscape(speaker)+"\"}"; return g_json.c_str();
}
EMSCRIPTEN_KEEPALIVE void wasm_asr_speaker_batch_destroy(void){g_speaker_batch.reset();g_last_error.clear();}
EMSCRIPTEN_KEEPALIVE int wasm_asr_diarization_available(void){return asr_diarization_available();}
EMSCRIPTEN_KEEPALIVE int wasm_asr_voiceprint_available(void){return g_engine?asr_engine_voiceprint_available(g_engine):0;}
EMSCRIPTEN_KEEPALIVE const char* wasm_asr_stats_json(void){return g_engine?ReadJson(asr_engine_stats_json):"{}";}
EMSCRIPTEN_KEEPALIVE const char* wasm_asr_speakers_json(void){return g_engine?ReadJson(asr_engine_speakers_json):"[]";}
EMSCRIPTEN_KEEPALIVE const char* wasm_asr_voiceprint_profiles(void){return g_engine?ReadJson(asr_engine_voiceprint_profiles):"[]";}
EMSCRIPTEN_KEEPALIVE const char* wasm_asr_voiceprint_suggest(int32_t k){
 if(!g_engine){g_last_error="ASR engine is not initialized";return "[]";}std::vector<char>b(65536,'\0');int r=asr_engine_voiceprint_suggest(g_engine,k,b.data(),b.size());
 if(r<0){const char*e=EngineError();g_last_error=(e&&*e)?e:"voiceprint suggest failed";return "[]";}g_last_error.clear();g_json=b.data();return g_json.c_str();
}
EMSCRIPTEN_KEEPALIVE int wasm_asr_enroll_speaker(const float*s,int32_t n,const char*id,const char*name){
 if(!g_engine){g_last_error="ASR engine is not initialized";return -1;}return EngineResult(asr_engine_enroll_speaker(g_engine,s,n,id,name),"speaker enrollment failed");
}
EMSCRIPTEN_KEEPALIVE int wasm_asr_rename_speaker(const char*id,const char*name){if(!g_engine){g_last_error="ASR engine is not initialized";return -1;}return EngineResult(asr_engine_rename_speaker(g_engine,id,name),"speaker rename failed");}
EMSCRIPTEN_KEEPALIVE int wasm_asr_delete_voiceprint(const char*id){if(!g_engine){g_last_error="ASR engine is not initialized";return -1;}return EngineResult(asr_engine_voiceprint_delete(g_engine,id),"speaker delete failed");}
EMSCRIPTEN_KEEPALIVE int wasm_asr_label_speaker(double t0,double t1,const char*id,const char*name){if(!g_engine){g_last_error="ASR engine is not initialized";return -1;}return EngineResult(asr_engine_label_speaker(g_engine,t0,t1,id,name),"speaker label failed");}
EMSCRIPTEN_KEEPALIVE int wasm_asr_reject_speaker(double t0,double t1,const char*id){if(!g_engine){g_last_error="ASR engine is not initialized";return -1;}return EngineResult(asr_engine_reject_speaker(g_engine,t0,t1,id),"speaker rejection failed");}
EMSCRIPTEN_KEEPALIVE int wasm_asr_unlabel_speaker(double t0,double t1){if(!g_engine){g_last_error="ASR engine is not initialized";return -1;}return EngineResult(asr_engine_unlabel_speaker(g_engine,t0,t1),"speaker unlabel failed");}
EMSCRIPTEN_KEEPALIVE int wasm_asr_merge_speakers(const char*a,const char*b){if(!g_engine){g_last_error="ASR engine is not initialized";return -1;}return EngineResult(asr_engine_merge_speakers(g_engine,a,b),"speaker merge failed");}
EMSCRIPTEN_KEEPALIVE int wasm_asr_relabel(void){if(!g_engine){g_last_error="ASR engine is not initialized";return -1;}return EngineResult(asr_engine_relabel(g_engine),"speaker relabel failed");}
EMSCRIPTEN_KEEPALIVE int wasm_asr_voiceprint_save(const char*path){if(!g_engine){g_last_error="ASR engine is not initialized";return -1;}return EngineResult(asr_engine_voiceprint_save(g_engine,path),"voiceprint save failed");}
EMSCRIPTEN_KEEPALIVE const char* wasm_asr_audio_reader_open(const char* path) {
  if (g_audio_reader) { asr_audio_reader_close(g_audio_reader); g_audio_reader = nullptr; }
  int32_t channels = 0, sample_rate = 0;
  int64_t frames = -1;
  char format[64] = {}, err[1024] = {};
  const int rc = asr_audio_reader_open(path, &g_audio_reader, &channels, &sample_rate,
                                       &frames, format, sizeof(format), err, sizeof(err));
  if (rc < 0) {
    g_last_error = err[0] ? err : "audio reader open failed";
    g_json = "{\"ok\":false,\"code\":" + std::to_string(rc) +
             ",\"error\":\"" + JsonEscape(g_last_error) + "\"}";
  } else {
    g_last_error.clear();
    g_json = "{\"ok\":true,\"channels\":" + std::to_string(channels) +
             ",\"sampleRate\":" + std::to_string(sample_rate) +
             ",\"frames\":" + std::to_string(frames) +
             ",\"format\":\"" + JsonEscape(format) + "\"}";
  }
  return g_json.c_str();
}
EMSCRIPTEN_KEEPALIVE int wasm_asr_audio_reader_read(float* samples, int32_t max_frames) {
  if (!g_audio_reader || !samples || max_frames <= 0) {
    g_last_error = "audio reader is not open or output buffer is invalid";
    return -1;
  }
  int64_t got = 0;
  char err[1024] = {};
  const int rc = asr_audio_reader_read(g_audio_reader, samples, max_frames, &got, err, sizeof(err));
  if (rc < 0) {
    g_last_error = err[0] ? err : "audio reader read failed";
    return rc;
  }
  g_last_error.clear();
  return static_cast<int32_t>(got);
}
EMSCRIPTEN_KEEPALIVE int wasm_asr_audio_reader_status(void) {
  if (!g_audio_reader) { g_last_error = "audio reader is not open"; return -1; }
  int32_t state = -1;
  const int rc = asr_audio_reader_status(g_audio_reader, &state, nullptr, nullptr);
  if (rc < 0) { g_last_error = "audio reader status failed"; return rc; }
  return state;
}
EMSCRIPTEN_KEEPALIVE void wasm_asr_audio_reader_close(void) {
  if (g_audio_reader) { asr_audio_reader_close(g_audio_reader); g_audio_reader = nullptr; }
}

}