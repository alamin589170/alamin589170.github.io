// AS ভয়েস কিবোর্ড — web/PWA version (PC + iPhone)
// Engine: TinyASR (TelegramMessenger / dkaraush), Apache-2.0.
// Models trained primarily on YODAS v3 (ESPnet, CC BY 3.0); Silero VAD (MIT).
// First visit downloads the Bengali model (~38 MB total) from HuggingFace,
// then everything is cached and works fully offline. Audio never leaves the device.
"use strict";

const HF = "https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models/";
const FILES = [
  { name: "bn.tzf.gz", label: "বাংলা মডেল" },
  { name: "silero_vad.onnx.gz", label: "ভয়েস শনাক্ত" },
  { name: "tinypar.tpar.gz", label: "অনুচ্ছেদ" }
];

const $ = id => document.getElementById(id);
const micBtn = $("mic"), statusEl = $("status"), out = $("out"), bar = $("bar");
let x = null;          // wasm exports
let modelsPtr = 0;
let ready = false;
let recording = false;
let mediaRecorder = null;
let chunks = [];

function setStatus(s) { statusEl.textContent = s; }
function mem() { return new Uint8Array(x.memory.buffer); }
function cstr(s) {
  const b = new TextEncoder().encode(s + "\0");
  const p = x.tinyasr_alloc(b.length);
  mem().set(b, p);
  return p;
}
function readStr(p) {
  if (!p) return "";
  const m = mem();
  let end = p;
  while (m[end]) end++;
  return new TextDecoder().decode(m.slice(p, end));
}
function putBytes(u8) {
  const p = x.tinyasr_alloc(u8.length);
  mem().set(u8, p);
  return [p, u8.length];
}

async function fetchCached(url, label) {
  const cache = await caches.open("as-voice-keyboard-v1");
  const hit = await cache.match(url);
  if (hit) return new Uint8Array(await hit.arrayBuffer());
  setStatus(label + " ডাউনলোড হচ্ছে… (প্রথমবারই)");
  bar.style.display = "block";
  const res = await fetch(url);
  if (!res.ok) throw new Error(label + " ডাউনলোড হয়নি: " + res.status);
  const total = +res.headers.get("content-length") || 0;
  const reader = res.body.getReader();
  const parts = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    got += value.length;
    if (total) bar.value = Math.round(got / total * 100);
  }
  bar.style.display = "none";
  const buf = new Uint8Array(got);
  let off = 0;
  for (const p of parts) { buf.set(p, off); off += p.length; }
  await cache.put(url, new Response(buf.slice(), {
    headers: { "content-type": "application/octet-stream" }
  }));
  return buf;
}

async function gunzip(u8) {
  const stream = new Blob([u8]).stream()
    .pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function init() {
  try {
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("sw.js").catch(() => {});
    }
    // wasm: relaxed-SIMD if the browser supports it, else plain SIMD128
    let wasmBytes = null;
    for (const name of ["tinyasr-relaxed.wasm.b64", "tinyasr.wasm.b64"]) {
      try {
        const t = await (await fetch(name)).text();
        const bin = atob(t.trim());
        const b = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) b[i] = bin.charCodeAt(i);
        if (WebAssembly.validate(b)) { wasmBytes = b; break; }
      } catch (e) { /* try next */ }
    }
    if (!wasmBytes) throw new Error("এই ব্রাউজারে WebAssembly চলছে না");
    const { instance } = await WebAssembly.instantiate(wasmBytes, {
      env: { now: () => performance.now() / 1000 }
    });
    x = instance.exports;

    const bufs = [];
    for (const f of FILES) {
      bufs.push(await gunzip(await fetchCached(HF + f.name, f.label)));
    }
    const [asr, vad, para] = bufs.map(putBytes);
    const err = x.tinyasr_alloc(512);
    modelsPtr = x.tinyasr_load(asr[0], asr[1], vad[0], vad[1], err, 512);
    if (!modelsPtr) throw new Error("মডেল লোড হয়নি: " + readStr(err));
    x.tinyasr_set_para(modelsPtr, para[0], para[1], err, 512);
    x.tinyasr_dealloc(err, 512);
    ready = true;
    setStatus("প্রস্তুত ✅ 🎙 চাপ দিয়ে বাংলায় বলুন (অফলাইন চলবে)");
  } catch (e) {
    setStatus("সমস্যা: " + e.message);
  }
}

function transcribe(samples) {
  const err = x.tinyasr_alloc(512);
  const lang = cstr("bn");
  const f = x.tinyasr_file_new(modelsPtr, lang, 0, err, 512);
  x.tinyasr_dealloc(lang, 3);
  if (!f) {
    const msg = readStr(err);
    x.tinyasr_dealloc(err, 512);
    throw new Error(msg || "recognition শুরু হয়নি");
  }
  x.tinyasr_dealloc(err, 512);
  for (let off = 0; off < samples.length; off += 16000) {
    const chunk = samples.subarray(off, Math.min(off + 16000, samples.length));
    const p = x.tinyasr_alloc(chunk.length * 4);
    new Float32Array(x.memory.buffer, p, chunk.length).set(chunk);
    x.tinyasr_file_push(f, p, chunk.length);
    x.tinyasr_dealloc(p, chunk.length * 4);
  }
  x.tinyasr_file_finish(f);
  const words = [];
  let p;
  while ((p = x.tinyasr_file_next(f)) !== 0) {
    for (const w of JSON.parse(readStr(p))) {
      if (words.length && !w.join) words.push(" ");
      words.push(w.text);
    }
  }
  x.tinyasr_file_free(f);
  return words.join("").trim();
}

async function decodeTo16k(blob) {
  const buf = await blob.arrayBuffer();
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  const audio = await ctx.decodeAudioData(buf);
  const len = Math.ceil(audio.duration * 16000);
  const off = new OfflineAudioContext(1, len, 16000);
  const src = off.createBufferSource();
  src.buffer = audio;
  src.connect(off.destination);
  src.start();
  const rendered = await off.startRendering();
  ctx.close();
  return rendered.getChannelData(0);
}

micBtn.addEventListener("click", async () => {
  if (!ready) { setStatus("একটু অপেক্ষা করুন — মডেল তৈরি হচ্ছে"); return; }
  if (recording) { mediaRecorder.stop(); return; }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    chunks = [];
    mediaRecorder = new MediaRecorder(stream);
    mediaRecorder.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
    mediaRecorder.onstop = async () => {
      recording = false;
      stream.getTracks().forEach(t => t.stop());
      micBtn.textContent = "🎙 বলুন";
      micBtn.classList.remove("rec");
      setStatus("লেখা তৈরি হচ্ছে…");
      try {
        const samples = await decodeTo16k(new Blob(chunks));
        if (samples.length < 5333) {
          setStatus("খুব ছোট শোনা গেছে — আবার বলুন");
          return;
        }
        // let the status paint before the blocking wasm call
        await new Promise(r => setTimeout(r, 30));
        const text = transcribe(samples);
        if (text) {
          out.value = (out.value ? out.value.replace(/\s+$/, "") + " " : "") + text + " ";
          setStatus("✅ লেখা তৈরি — কপি করে যেকোনো অ্যাপে বসান");
        } else {
          setStatus("বোঝা যায়নি — আবার স্পষ্ট করে বলুন");
        }
      } catch (e) {
        setStatus("হয়নি: " + e.message);
      }
    };
    mediaRecorder.start();
    recording = true;
    micBtn.textContent = "⏹ থামান";
    micBtn.classList.add("rec");
    setStatus("🔴 শুনছি… বলা শেষ হলে থামান চাপুন");
  } catch (e) {
    setStatus("মাইকের অনুমতি লাগবে — ব্রাউজারে Allow করুন");
  }
});

$("copy").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(out.value);
    setStatus("✅ কপি হয়েছে");
  } catch (e) {
    out.select();
    document.execCommand("copy");
    setStatus("✅ কপি হয়েছে");
  }
});
$("share").addEventListener("click", async () => {
  if (navigator.share) {
    try { await navigator.share({ text: out.value }); } catch (e) { /* cancelled */ }
  } else {
    setStatus("এই ব্রাউজারে শেয়ার নেই — কপি করুন");
  }
});
$("clear").addEventListener("click", () => { out.value = ""; });

init();
