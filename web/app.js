let ws = null;
let audioUnlocked = false;
let latestState = null;
let editorsLoaded = false;
let voiceSelectSignature = "";
let selectedRefAudioId = "";
let playingRefId = "";
let scriptGeneration = null;
let douyinAuthKnown = false;
let douyinLoggedIn = false;
let douyinBannerDismissed = false;
let douyinBannerReason = "";

const MAX_REF_FILE_BYTES = 7 * 1024 * 1024;
const DEFAULT_MIMO_VOICES = [
  { id: "mimo_default", label: "默认自动 (冰糖/Mia)" },
  { id: "冰糖", label: "冰糖 (女·中文默认)" },
  { id: "茉莉", label: "茉莉 (女)" },
  { id: "苏打", label: "苏打 (男)" },
  { id: "白桦", label: "白桦 (男)" },
  { id: "Mia", label: "Mia (女·英文)" },
  { id: "Chloe", label: "Chloe (女·英文)" },
  { id: "Milo", label: "Milo (男·英文)" },
  { id: "Dean", label: "Dean (男·英文)" },
];

const audioEl = document.getElementById("ttsPlayer");
const previewAudioEl = document.getElementById("ttsPreviewPlayer");

audioEl.onended = () => notifyAudioEnded();
audioEl.onerror = () => notifyAudioEnded();

if (previewAudioEl) {
  previewAudioEl.onended = () => onPreviewAudioStopped();
  previewAudioEl.onerror = () => onPreviewAudioStopped();
}

function notifyAudioEnded() {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ event: "audio_ended" }));
  }
}

function playAudio(data) {
  if (audioUnlocked) {
    const mime = data.audio_mime || "audio/mpeg";
    audioEl.src = `data:${mime};base64,${data.audio_b64}`;
    audioEl.play().catch(() => {
      notifyAudioEnded();
    });
  } else {
    // 若用户未点激活声音，提示并延迟释放锁避免阻塞队列
    document.getElementById("speakingText").textContent =
      "⚠️ [尚未点击右上角激活声音] " + (data.text || "");
    setTimeout(() => notifyAudioEnded(), 1200);
  }
}

function markAudioUnlocked() {
  audioUnlocked = true;
  const btn = document.getElementById("unlockAudioBtn");
  btn.textContent = "🔊 声音已激活（跨平台输出中）";
  btn.className = "btn success";
}

function unlockAudio() {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (Ctx) {
    const ctx = new Ctx();
    ctx.resume();
  }
  audioEl.src =
    "data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA";
  audioEl.play().catch(() => {});
  markAudioUnlocked();
}

function switchTab(name) {
  document.querySelectorAll(".tab").forEach((b) => {
    b.classList.toggle("active", b.dataset.tab === name);
  });
  ["director", "pitch", "knowledge"].forEach((t) => {
    document
      .getElementById(`tab-${t}`)
      .classList.toggle("hidden", t !== name);
  });
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
const esc = escapeHtml;

function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function populateSelectOptions(selectEl, items, selectedValue) {
  selectEl.innerHTML = "";
  (items || []).forEach((item) => {
    const opt = document.createElement("option");
    opt.value = item.id;
    opt.textContent = item.label || item.id;
    selectEl.appendChild(opt);
  });
  if (selectedValue && Array.from(selectEl.options).some((o) => o.value === selectedValue)) {
    selectEl.value = selectedValue;
  }
}

function getMimoVoices(state) {
  const list = state && Array.isArray(state.mimo_voices) && state.mimo_voices.length > 0
    ? state.mimo_voices
    : DEFAULT_MIMO_VOICES;
  return list;
}

function isMimoPresetVoice(voiceId, state) {
  return getMimoVoices(state).some((v) => v.id === voiceId);
}

function updateControlStripTts(s) {
  const cfg = s.config || {};
  const provider = cfg.tts_provider || "edge";
  const mode = cfg.tts_mode || "preset";
  const badge = document.getElementById("ttsEngineBadge");
  const voiceSel = document.getElementById("voiceSelect");
  const rateSel = document.getElementById("rateSelect");

  if (badge) {
    let badgeText = "🎙️ Edge 免费";
    let badgeClass = "provider-edge";
    let badgeTitle = "当前使用免费 Edge TTS，点击配置语音引擎与音色 API";

    if (provider === "mimo") {
      badgeClass = "provider-mimo";
      if (mode === "voicedesign") {
        badgeText = "🎨 MiMo·提示词音色";
        badgeTitle = cfg.tts_voice_prompt
          ? `MiMo 提示词定制音色：${cfg.tts_voice_prompt}`
          : "MiMo 提示词定制音色（点击配置）";
      } else if (mode === "voiceclone") {
        const ref = (s.tts_references || []).find((r) => r.id === cfg.tts_ref_audio_id);
        badgeText = ref ? `🧬 MiMo·克隆(${ref.name})` : "🧬 MiMo·克隆音色";
        badgeTitle = ref
          ? `MiMo 声音克隆 · 当前参考音频：${ref.name}`
          : "MiMo 参考音频克隆（点击上传或选择参考音频）";
      } else {
        badgeText = "✨ MiMo·预设";
        badgeTitle = "小米 MiMo TTS 预设音色模式（点击配置风格提示词与参数）";
      }
    } else if (provider === "openai_compat") {
      badgeClass = "provider-openai";
      badgeText = cfg.tts_api_voice
        ? `🔌 OpenAI · ${cfg.tts_api_voice}`
        : "🔌 OpenAI API";
      badgeTitle = "通用 OpenAI 兼容 TTS 接口（点击配置）";
    }

    badge.className = `tts-engine-badge ${badgeClass}`;
    badge.textContent = badgeText;
    badge.title = badgeTitle;
  }

  if (provider === "edge") {
    const voices = s.voices || [];
    const sig = "edge:" + voices.map((v) => v.id).join(",");
    if (voiceSelectSignature !== sig) {
      populateSelectOptions(voiceSel, voices, cfg.tts_voice);
      voiceSelectSignature = sig;
    } else if (cfg.tts_voice) {
      voiceSel.value = cfg.tts_voice;
    }
    if (cfg.tts_rate) rateSel.value = cfg.tts_rate;
    voiceSel.classList.remove("hidden");
    rateSel.classList.remove("hidden");
  } else if (provider === "mimo" && mode === "preset") {
    const mimoVoices = getMimoVoices(s);
    const sig = "mimo:" + mimoVoices.map((v) => v.id).join(",");
    const targetVoice = cfg.tts_api_voice || "mimo_default";
    if (voiceSelectSignature !== sig) {
      populateSelectOptions(voiceSel, mimoVoices, targetVoice);
      voiceSelectSignature = sig;
    } else if (Array.from(voiceSel.options).some((o) => o.value === targetVoice)) {
      voiceSel.value = targetVoice;
    }
    voiceSel.classList.remove("hidden");
    rateSel.classList.add("hidden");
  } else {
    voiceSel.classList.add("hidden");
    rateSel.classList.add("hidden");
  }
}

function renderPitchList(lines, activeIndex) {
  const box = document.getElementById("pitchList");
  box.innerHTML = "";
  if (!lines || lines.length === 0) {
    box.innerHTML = `<div class="muted">暂无口播稿，请在上方输入商品链接生成，或切到编辑标签添加。</div>`;
    return;
  }
  lines.forEach((line, idx) => {
    const row = document.createElement("div");
    row.className = "pitch-item" + (idx === activeIndex ? " active" : "");
    row.innerHTML = `
      <div style="display:flex;gap:10px;align-items:flex-start;">
        <span class="pitch-no">#${idx + 1}</span>
        <span>${esc(line)}</span>
      </div>
      <button class="btn ghost" style="padding:5px 10px;font-size:12px;" onclick="jumpPitch(${idx})">
        ▶ 从此句播
      </button>
    `;
    box.appendChild(row);
    if (idx === activeIndex) {
      row.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  });
}

function appendEvent(ev) {
  const feed = document.getElementById("eventFeed");
  const div = document.createElement("div");
  div.className = "ev-row";

  const labelMap = {
    chat: "💬 弹幕",
    gift: "🎁 送礼",
    like: "❤️ 点赞",
    follow: "➕ 关注",
    member: "👋 进房",
    stats: "🔥 在线",
    voice_qa: "🔊 语音插播",
    text_reply: "⌨️ 公屏回复",
    system: "系统",
    error: "异常",
  };
  const tagLabel = labelMap[ev.kind] || ev.kind;
  const detailText = ev.detail ? `：${esc(ev.detail)}` : "";
  div.innerHTML = `
    <span class="muted">[${esc(ev.ts || "")}]</span>
    <span class="ev-tag ${esc(ev.kind || "")}">${esc(tagLabel)}</span>
    <strong>${esc(ev.title || "")}</strong>${detailText}
  `;
  feed.prepend(div);
  while (feed.children.length > 100) {
    feed.removeChild(feed.lastChild);
  }
  if (douyinAuthKnown && !douyinLoggedIn && ev && ev.kind === "error") {
    const text = `${ev.title || ""} ${ev.detail || ""}`;
    if (text.includes("弹幕输入框") || text.includes("登录状态")) {
      douyinBannerDismissed = false;
      douyinBannerReason = "send_error";
      updateDouyinAuthUi();
    }
  }
}

function updateDouyinAuthUi() {
  const authBtn = document.getElementById("desktopDouyinAuthBtn");
  if (authBtn && douyinAuthKnown) {
    authBtn.textContent = douyinLoggedIn ? "🔄 切换抖音账号" : "🔑 登录抖音账号";
  }
  const banner = document.getElementById("douyinLoginBanner");
  const bannerText = document.getElementById("douyinLoginBannerText");
  if (!banner || !bannerText) return;
  if (!douyinAuthKnown || douyinLoggedIn || !douyinBannerReason) {
    banner.classList.add("hidden");
    banner.classList.remove("urgent");
    return;
  }
  const messages = {
    room_connected: "🔑 尚未登录抖音：未登录可能影响弹幕抓取或无法在公屏自动打字（建议用助播小号扫码，仅需登录一次）",
    text_reply: "⚠️ 开启「小号公屏打字」需要先登录抖音账号，否则无法在直播间发送公屏消息。",
    send_error: "⚠️ 公屏发言失败：检测到尚未登录抖音，请先扫码登录助播小号后重试。",
  };
  bannerText.textContent = messages[douyinBannerReason] || messages.room_connected;
  banner.classList.toggle("urgent", douyinBannerReason !== "room_connected");
  banner.classList.remove("hidden");
}

function applyState(s) {
  latestState = s;
  const cfg = s.config || {};

  // 房间状态徽章
  const roomBadge = document.getElementById("roomBadge");
  const statusLabels = {
    idle: "未连接直播间",
    connecting: "正在打开直播间...",
    connected: "🟢 正在监听直播间",
    error: "🔴 连接失败",
  };
  roomBadge.className = `room-badge ${s.room_status || "idle"}`;
  roomBadge.textContent = statusLabels[s.room_status] || s.room_status;
  if (window.douyinDesktop && s.room_status === "connected") {
    roomBadge.textContent = s.desktop_capturing ? "🟢 已捕获弹幕流" : "🟡 页面已连接，等待弹幕流";
  }

  const errBanner = document.getElementById("errorBanner");
  if (s.room_status === "error" && s.room_error) {
    errBanner.textContent = "⚠️ " + s.room_error;
    errBanner.classList.remove("hidden");
  } else {
    errBanner.classList.add("hidden");
  }

  if (douyinAuthKnown && !douyinLoggedIn) {
    if ((s.room_status === "connected" || s.room_status === "connecting") &&
        !douyinBannerDismissed && !douyinBannerReason) {
      douyinBannerReason = "room_connected";
      updateDouyinAuthUi();
    } else if (s.room_status === "idle" && douyinBannerReason === "room_connected") {
      douyinBannerReason = "";
      updateDouyinAuthUi();
    }
  }

  const urlInput = document.getElementById("liveUrlInput");
  if (!urlInput.value && cfg.live_url) {
    urlInput.value = cfg.live_url;
  }

  // 控制条 TTS 引擎徽章 & 音色/语速下拉框
  updateControlStripTts(s);

  // 开关状态
  document.getElementById("aiEnabledToggle").checked = !!cfg.ai_enabled;
  document.getElementById("voiceQaToggle").checked = !!cfg.voice_qa_enabled;
  document.getElementById("textReplyToggle").checked = !!cfg.text_reply_enabled;
  document.getElementById("dryRunToggle").checked = !!cfg.dry_run;

  const speakingPitch = !!(cfg.voice_enabled && cfg.voice_pitch_enabled);
  document.getElementById("startPitchBtn").disabled = speakingPitch;
  document.getElementById("pausePitchBtn").disabled = !speakingPitch;
  document.getElementById("qaQueueCount").textContent = s.qa_queue_size || 0;

  renderPitchList(s.pitch_lines || [], s.active_pitch_index);

  if (!editorsLoaded) {
    document.getElementById("pitchEditor").value = s.pitch_raw || "";
    document.getElementById("knowledgeEditor").value = s.knowledge || "";
    editorsLoaded = true;
  }
}

function connectWS() {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  ws = new WebSocket(`${proto}//${location.host}/ws`);

  ws.onopen = () => {
    document.getElementById("wsDot").className = "dot online";
    document.getElementById("wsStatusText").textContent = "后台实时已连接";
  };

  ws.onclose = () => {
    document.getElementById("wsDot").className = "dot";
    document.getElementById("wsStatusText").textContent = "连接断开，重连中...";
    setTimeout(connectWS, 2000);
  };

  ws.onmessage = (ev) => {
    const data = JSON.parse(ev.data);
    if (data.type === "state") {
      if (Array.isArray(data.recent_events)) {
        document.getElementById("eventFeed").innerHTML = "";
        data.recent_events.forEach((item) => appendEvent(item));
      }
      applyState(data);
    } else if (data.type === "event") {
      appendEvent(data);
    } else if (data.type === "speak") {
      document.getElementById("qaQueueCount").textContent =
        data.qa_queue_size || 0;
      if (latestState) {
        renderPitchList(latestState.pitch_lines || [], data.active_pitch_index);
      }
      const card = document.getElementById("nowSpeakingCard");
      const badge = document.getElementById("speakingBadge");
      if (data.kind === "qa") {
        card.className = "speaking-card qa";
        badge.className = "badge qa";
        badge.textContent = `🔥 语音插播答疑 · @${data.meta.nickname}`;
      } else {
        card.className = "speaking-card";
        badge.className = "badge";
        badge.textContent = `📢 循环讲品 (${data.meta.line_no}/${data.meta.total_lines})`;
      }
      document.getElementById("speakingText").textContent = data.text;
      playAudio(data);
    }
  };
}

async function apiRequest(url, options = {}) {
  const res = await fetch(url, options);
  let data = {};
  try {
    data = await res.json();
  } catch (_) {
    data = {};
  }
  if (!res.ok) {
    throw new Error(data.detail || data.error || `请求失败 (${res.status})`);
  }
  return data;
}

async function apiPost(url, body = {}) {
  return apiRequest(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function apiDelete(url) {
  return apiRequest(url, { method: "DELETE" });
}

async function connectRoom() {
  const live_url = document.getElementById("liveUrlInput").value.trim();
  try {
    await apiPost("/api/room/connect", { live_url });
  } catch (e) {
    alert(e.message);
  }
}

async function disconnectRoom() {
  await apiPost("/api/room/disconnect");
}

async function voiceAction(action) {
  if (action === "start_pitch" && !audioUnlocked) {
    unlockAudio();
  }
  await apiPost("/api/voice/control", { action });
}

async function jumpPitch(index) {
  if (!audioUnlocked) unlockAudio();
  await apiPost("/api/voice/control", { action: "jump_pitch", index });
}

async function quickSaveToggles() {
  const cfg = (latestState && latestState.config) || {};
  const provider = cfg.tts_provider || "edge";
  const mode = cfg.tts_mode || "preset";

  const patch = {
    ai_enabled: document.getElementById("aiEnabledToggle").checked,
    voice_qa_enabled: document.getElementById("voiceQaToggle").checked,
    text_reply_enabled: document.getElementById("textReplyToggle").checked,
    dry_run: document.getElementById("dryRunToggle").checked,
  };

  if (provider === "edge") {
    patch.tts_voice = document.getElementById("voiceSelect").value;
    patch.tts_rate = document.getElementById("rateSelect").value;
  } else if (provider === "mimo" && mode === "preset") {
    patch.tts_api_voice = document.getElementById("voiceSelect").value;
  }

  try {
    await apiPost("/api/config", patch);
    if (patch.text_reply_enabled && douyinAuthKnown && !douyinLoggedIn) {
      douyinBannerDismissed = false;
      douyinBannerReason = "text_reply";
      updateDouyinAuthUi();
    }
  } catch (e) {
    alert(e.message);
  }
}

function generateScript(product) {
  if (!scriptGeneration) {
    scriptGeneration = requestScript(product).finally(() => { scriptGeneration = null; });
  }
  return scriptGeneration;
}

async function requestScript(product) {
  const btn = document.getElementById("genScriptBtn");
  const statusEl = document.getElementById("genStatusText");
  btn.disabled = true;
  statusEl.textContent = "正在提取商品信息并请求 AI 生成口播稿，请稍候 (约 5~12 秒)...";
  try {
    const data = await apiPost("/api/script/generate", {
      product_url: product?.url || document.getElementById("productUrlInput").value,
      extra_notes: document.getElementById("extraNotesInput").value,
      ...(product && { extracted_title: product.title, extracted_text: product.text }),
    });
    if (data.needs_login) {
      statusEl.textContent = data.detail;
      return;
    }

    const pitchEditor = document.getElementById("pitchEditor");
    const knowledgeEditor = document.getElementById("knowledgeEditor");
    if (typeof data.pitch_raw === "string") {
      pitchEditor.value = data.pitch_raw;
      knowledgeEditor.value = data.knowledge;
    } else {
      pitchEditor.value = `# 商品口播讲解稿：${data.product_title}\n` + (data.pitch_lines || []).join("\n");
      let knowledge = knowledgeEditor.value.trim();
      if (data.qa_entry && !knowledge.includes(data.qa_entry)) {
        knowledge += "\n" + data.qa_entry;
        knowledgeEditor.value = knowledge;
      }
      await apiPost("/api/script/save", { pitch_raw: pitchEditor.value, knowledge });
    }
    statusEl.textContent = `✅ 已生成并应用「${data.product_title}」共 ${(data.pitch_lines || []).length} 句口播稿！`;
  } catch (e) {
    statusEl.textContent = "❌ " + e.message;
  } finally {
    btn.disabled = false;
  }
}

async function saveScripts() {
  const pitch_raw = document.getElementById("pitchEditor").value;
  const knowledge = document.getElementById("knowledgeEditor").value;
  const data = await apiPost("/api/script/save", { pitch_raw, knowledge });
  const msg = `✅ 已保存热生效（共 ${data.line_count} 句口播词）`;
  document.getElementById("savePitchHint").textContent = msg;
  document.getElementById("saveKnowledgeHint").textContent = msg;
  setTimeout(() => {
    document.getElementById("savePitchHint").textContent = "";
    document.getElementById("saveKnowledgeHint").textContent = "";
  }, 3000);
}

async function manualInterject(action) {
  const input = document.getElementById("manualInput");
  const text = input.value.trim();
  if (!text) return;
  if (action === "interject_voice" && !audioUnlocked) {
    unlockAudio();
  }
  try {
    await apiPost("/api/voice/control", { action, text });
    input.value = "";
  } catch (e) {
    alert(e.message);
  }
}

/* ==================== 设置弹窗与 TTS 配置 ==================== */

function switchSettingsTab(tabName) {
  const target = tabName === "tts" ? "tts" : "llm";
  document.querySelectorAll(".modal-tab").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.settingsTab === target);
  });
  ["llm", "tts"].forEach((t) => {
    const pane = document.getElementById(`settings-tab-${t}`);
    if (pane) pane.classList.toggle("hidden", t !== target);
  });
}

function getSelectedRadio(name, fallback) {
  const checked = document.querySelector(`input[name="${name}"]:checked`);
  return checked ? checked.value : fallback;
}

function setSelectedRadio(name, value) {
  const radios = document.querySelectorAll(`input[name="${name}"]`);
  let matched = false;
  radios.forEach((r) => {
    if (r.value === value) {
      r.checked = true;
      matched = true;
    } else {
      r.checked = false;
    }
  });
  if (!matched && radios.length > 0) {
    radios[0].checked = true;
  }
}

function fillInput(id, value) {
  const el = document.getElementById(id);
  if (!el) return;
  el.value = value;
  el.focus();
}

function onTtsProviderChange() {
  syncTtsModalVisibility();
}

function onTtsModeChange() {
  syncTtsModalVisibility();
}

function syncTtsModalVisibility() {
  const provider = getSelectedRadio("cfgTtsProvider", "edge");
  const mode = getSelectedRadio("cfgTtsMode", "preset");

  document.querySelectorAll("#ttsProviderGroup .option-card").forEach((card) => {
    card.classList.toggle("selected", card.dataset.provider === provider);
  });
  document.querySelectorAll("#ttsModeGroup .option-card").forEach((card) => {
    card.classList.toggle("selected", card.dataset.mode === mode);
  });

  const isEdge = provider === "edge";
  const isMimo = provider === "mimo";
  const isOpenai = provider === "openai_compat";

  document.getElementById("ttsEdgeSection").classList.toggle("hidden", !isEdge);
  document.getElementById("ttsApiSection").classList.toggle("hidden", isEdge);
  document.getElementById("ttsMimoSection").classList.toggle("hidden", !isMimo);
  document.getElementById("ttsOpenaiSection").classList.toggle("hidden", !isOpenai);
  document.getElementById("ttsStyleSection").classList.toggle("hidden", isEdge);

  if (isMimo) {
    document.getElementById("mimoPresetPanel").classList.toggle("hidden", mode !== "preset");
    document
      .getElementById("mimoVoiceDesignPanel")
      .classList.toggle("hidden", mode !== "voicedesign");
    document
      .getElementById("mimoVoiceClonePanel")
      .classList.toggle("hidden", mode !== "voiceclone");
  }

  // 智能更新模型名称 placeholder 与风格提示词文案
  const modelInput = document.getElementById("cfgTtsModel");
  const styleLabel = document.getElementById("ttsStylePromptLabel");
  if (isMimo) {
    if (mode === "voicedesign") {
      modelInput.placeholder = "留空自动选择: mimo-v2.5-tts-voicedesign";
      styleLabel.textContent = "补充语气 / 风格说明 (TTS_STYLE_PROMPT，可选)";
    } else if (mode === "voiceclone") {
      modelInput.placeholder = "留空自动选择: mimo-v2.5-tts-voiceclone";
      styleLabel.textContent = "克隆音色语气 / 情绪提示词 (TTS_STYLE_PROMPT，可选)";
    } else {
      modelInput.placeholder = "留空自动选择: mimo-v2.5-tts（或填 mimo-v2-tts）";
      styleLabel.textContent = "风格与情绪提示词 (TTS_STYLE_PROMPT，可选)";
    }
  } else if (isOpenai) {
    modelInput.placeholder = "留空自动选择: gpt-4o-mini-tts";
    styleLabel.textContent = "语音风格 / 指令提示词 (instructions，可选)";
  }
}

function setStatusMessage(elId, text, tone = "") {
  const el = document.getElementById(elId);
  if (!el) return;
  el.textContent = text;
  el.className = el.classList.contains("preview-status")
    ? `preview-status ${tone || "muted"}`
    : `status-line ${tone || "muted"}`;
}

function renderTtsReferences() {
  const box = document.getElementById("ttsRefList");
  if (!box) return;
  const refs = (latestState && latestState.tts_references) || [];

  if (refs.length === 0) {
    box.innerHTML = `<div class="ref-empty">尚未上传参考音频，请先上传一段 3–15 秒清晰 WAV/MP3 干声。</div>`;
    return;
  }

  box.innerHTML = refs
    .map((ref) => {
      const isSelected = ref.id === selectedRefAudioId;
      const isPlaying = ref.id === playingRefId;
      const fmtBadge = (ref.mime || "").includes("wav") || (ref.filename || "").toLowerCase().endsWith(".wav")
        ? "WAV"
        : "MP3";
      const displayName = ref.name || ref.filename || ref.id;
      const safeId = esc(ref.id);
      return `
        <div class="ref-item ${isSelected ? "active" : ""}" data-ref-id="${safeId}" onclick="selectTtsReference(this.dataset.refId)">
          <div class="ref-main">
            <input
              type="radio"
              name="ttsRefRadio"
              ${isSelected ? "checked" : ""}
              onclick="event.stopPropagation(); selectTtsReference(this.closest('.ref-item').dataset.refId)"
            />
            <div class="ref-info">
              <div class="ref-name" title="${esc(displayName)}">${esc(displayName)}</div>
              <div class="ref-meta">
                <span class="ref-badge">${esc(fmtBadge)}</span>
                <span>${esc(formatBytes(ref.size_bytes))}</span>
                ${ref.filename && ref.filename !== displayName ? `<span title="${esc(ref.filename)}">${esc(ref.filename)}</span>` : ""}
              </div>
            </div>
          </div>
          <div class="ref-actions" onclick="event.stopPropagation()">
            <button
              type="button"
              class="btn ghost sm"
              data-ref-id="${safeId}"
              onclick="playTtsReference(this.dataset.refId)"
            >
              ${isPlaying ? "⏹ 停止" : "▶ 播放原声"}
            </button>
            <button
              type="button"
              class="btn danger sm"
              data-ref-id="${safeId}"
              onclick="deleteTtsReference(this.dataset.refId)"
            >
              🗑 删除
            </button>
          </div>
        </div>
      `;
    })
    .join("");
}

function selectTtsReference(refId) {
  selectedRefAudioId = refId || "";
  renderTtsReferences();
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("读取本地音频文件失败"));
    reader.readAsDataURL(file);
  });
}

async function uploadTtsReference() {
  const fileInput = document.getElementById("ttsRefFileInput");
  const nameInput = document.getElementById("ttsRefNameInput");
  const uploadBtn = document.getElementById("ttsRefUploadBtn");

  const file = fileInput.files && fileInput.files[0];
  if (!file) {
    setStatusMessage("ttsRefUploadStatus", "❌ 请先选择一个 WAV 或 MP3 参考音频文件", "err");
    return;
  }

  const lowerName = (file.name || "").toLowerCase();
  const isWav = lowerName.endsWith(".wav");
  const isMp3 = lowerName.endsWith(".mp3");
  if (!isWav && !isMp3) {
    setStatusMessage("ttsRefUploadStatus", "❌ 仅支持 .wav 或 .mp3 格式的音频文件", "err");
    return;
  }

  if (file.size === 0) {
    setStatusMessage("ttsRefUploadStatus", "❌ 所选音频文件为空，请重新选择", "err");
    return;
  }

  if (file.size > MAX_REF_FILE_BYTES) {
    setStatusMessage(
      "ttsRefUploadStatus",
      `❌ 文件过大 (${formatBytes(file.size)})，参考音频需不超过 7 MB`,
      "err"
    );
    return;
  }

  uploadBtn.disabled = true;
  setStatusMessage("ttsRefUploadStatus", "⏳ 正在上传并校验参考音频...", "muted");

  try {
    const dataUrl = await readFileAsDataUrl(file);
    const commaIdx = dataUrl.indexOf(",");
    const audio_b64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
    const mime = isWav ? "audio/wav" : "audio/mpeg";
    const customName =
      nameInput.value.trim() || file.name.replace(/\.(wav|mp3)$/i, "");

    const res = await apiPost("/api/tts/references", {
      name: customName,
      filename: file.name,
      mime,
      audio_b64,
    });

    if (latestState) {
      latestState.tts_references = res.references || [];
    }
    if (res.reference && res.reference.id) {
      selectedRefAudioId = res.reference.id;
    }
    fileInput.value = "";
    nameInput.value = "";
    renderTtsReferences();
    setStatusMessage(
      "ttsRefUploadStatus",
      `✅ 上传成功并已选中「${(res.reference && res.reference.name) || customName}」`,
      "ok"
    );
  } catch (e) {
    setStatusMessage("ttsRefUploadStatus", `❌ 上传失败：${e.message}`, "err");
  } finally {
    uploadBtn.disabled = false;
  }
}

function stopPreviewAudio() {
  if (previewAudioEl) {
    previewAudioEl.pause();
    previewAudioEl.removeAttribute("src");
    previewAudioEl.load();
  }
  onPreviewAudioStopped();
}

function onPreviewAudioStopped() {
  const wasPlayingRef = !!playingRefId;
  playingRefId = "";
  const stopBtn = document.getElementById("ttsPreviewStopBtn");
  if (stopBtn) stopBtn.classList.add("hidden");
  if (wasPlayingRef) {
    renderTtsReferences();
  }
}

function playTtsReference(refId) {
  if (!refId || !previewAudioEl) return;
  if (playingRefId === refId) {
    stopPreviewAudio();
    return;
  }
  stopPreviewAudio();
  playingRefId = refId;
  renderTtsReferences();

  previewAudioEl.src = `/api/tts/references/${encodeURIComponent(refId)}/audio?t=${Date.now()}`;
  const stopBtn = document.getElementById("ttsPreviewStopBtn");
  if (stopBtn) stopBtn.classList.remove("hidden");

  previewAudioEl.play().catch((err) => {
    onPreviewAudioStopped();
    setStatusMessage(
      "ttsRefUploadStatus",
      `❌ 播放参考音频失败：${err.message || "浏览器阻止了播放"}`,
      "err"
    );
  });
}

async function deleteTtsReference(refId) {
  if (!refId) return;
  try {
    if (playingRefId === refId) {
      stopPreviewAudio();
    }
    const res = await apiDelete(`/api/tts/references/${encodeURIComponent(refId)}`);
    if (latestState) {
      latestState.tts_references = res.references || [];
      if (latestState.config && latestState.config.tts_ref_audio_id === refId) {
        latestState.config.tts_ref_audio_id = "";
        updateControlStripTts(latestState);
      }
    }
    if (selectedRefAudioId === refId) {
      selectedRefAudioId = "";
    }
    renderTtsReferences();
    setStatusMessage("ttsRefUploadStatus", "🗑️ 已删除参考音频", "muted");
  } catch (e) {
    setStatusMessage("ttsRefUploadStatus", `❌ 删除失败：${e.message}`, "err");
  }
}

function collectTtsFormConfig({ forSave = false } = {}) {
  const cfg = (latestState && latestState.config) || {};
  const provider = getSelectedRadio("cfgTtsProvider", "edge");
  const mode = getSelectedRadio("cfgTtsMode", "preset");
  const apiKeyRaw = document.getElementById("cfgTtsApiKey").value.trim();

  let speedNum = Number(document.getElementById("cfgTtsSpeed").value);
  if (!Number.isFinite(speedNum)) speedNum = 1.0;
  speedNum = Math.min(4.0, Math.max(0.25, speedNum));

  let apiVoice = cfg.tts_api_voice || "mimo_default";
  if (provider === "mimo") {
    apiVoice = document.getElementById("cfgMimoVoice").value || "mimo_default";
  } else if (provider === "openai_compat") {
    apiVoice = document.getElementById("cfgOpenaiVoice").value.trim() || "alloy";
  }

  const out = {
    tts_provider: provider,
    tts_voice: document.getElementById("cfgEdgeVoice").value || cfg.tts_voice || "zh-CN-XiaoxiaoNeural",
    tts_rate: document.getElementById("cfgEdgeRate").value || cfg.tts_rate || "+8%",
    tts_api_base_url: document.getElementById("cfgTtsBaseUrl").value.trim(),
    tts_mode: mode,
    tts_model: document.getElementById("cfgTtsModel").value.trim(),
    tts_api_voice: apiVoice,
    tts_voice_prompt: document.getElementById("cfgTtsVoicePrompt").value.trim(),
    tts_style_prompt: document.getElementById("cfgTtsStylePrompt").value.trim(),
    tts_ref_audio_id: selectedRefAudioId || "",
    tts_output_format: document.getElementById("cfgTtsOutputFormat").value || "wav",
    tts_speed: speedNum,
    tts_fallback_edge: document.getElementById("cfgTtsFallbackEdge").checked,
  };

  if (apiKeyRaw) {
    out.tts_api_key = apiKeyRaw;
  } else if (forSave) {
    out.tts_api_key = "";
  }

  return out;
}

async function previewTtsConfig() {
  const btn = document.getElementById("ttsPreviewBtn");
  const stopBtn = document.getElementById("ttsPreviewStopBtn");
  const text = document.getElementById("ttsPreviewText").value.trim();

  if (!text) {
    setStatusMessage("ttsPreviewStatus", "❌ 请先输入一段试听文本", "err");
    return;
  }

  const config_override = collectTtsFormConfig({ forSave: false });

  if (config_override.tts_provider === "mimo" && config_override.tts_mode === "voicedesign" && !config_override.tts_voice_prompt) {
    setStatusMessage("ttsPreviewStatus", "❌ 提示词定制音色模式必须填写「音色描述提示词」", "err");
    return;
  }
  if (config_override.tts_provider === "mimo" && config_override.tts_mode === "voiceclone" && !config_override.tts_ref_audio_id) {
    setStatusMessage("ttsPreviewStatus", "❌ 克隆音色模式请先上传并选中一条参考音频", "err");
    return;
  }

  stopPreviewAudio();
  btn.disabled = true;
  setStatusMessage("ttsPreviewStatus", "⏳ 正在请求语音合成并准备试听...", "muted");

  try {
    const res = await apiPost("/api/tts/preview", {
      text,
      config_override,
    });

    if (!res.ok) {
      setStatusMessage(
        "ttsPreviewStatus",
        `❌ 试听失败：${res.error || "合成服务返回异常"}`,
        "err"
      );
      return;
    }

    const mime = res.audio_mime || "audio/mpeg";
    previewAudioEl.src = `data:${mime};base64,${res.audio_b64}`;
    if (stopBtn) stopBtn.classList.remove("hidden");

    const modePart = res.mode ? ` / ${res.mode}` : "";
    const modelPart = res.model ? ` · 模型: ${res.model}` : "";
    const msPart = typeof res.elapsed_ms === "number" ? ` · 耗时 ${res.elapsed_ms} ms` : "";
    setStatusMessage(
      "ttsPreviewStatus",
      `✅ 试听中 · 引擎: ${res.provider || config_override.tts_provider}${modePart}${modelPart}${msPart}`,
      "ok"
    );

    await previewAudioEl.play();
  } catch (e) {
    onPreviewAudioStopped();
    setStatusMessage("ttsPreviewStatus", `❌ 试听失败：${e.message}`, "err");
  } finally {
    btn.disabled = false;
  }
}

function openSettings(defaultTab = "llm") {
  if (!latestState || !latestState.config) return;
  const cfg = latestState.config;

  // Tab 1: AI 与直播间
  document.getElementById("cfgBaseUrl").value = cfg.llm_base_url || "";
  document.getElementById("cfgApiKey").value = "";
  document.getElementById("apiKeyHint").textContent = cfg.has_api_key
    ? `当前已配置 (${cfg.llm_api_key_masked})`
    : "尚未配置密钥";
  document.getElementById("cfgModel").value = cfg.llm_model || "";
  document.getElementById("cfgBotNick").value = cfg.bot_nickname || "";
  document.getElementById("cfgCooldown").value = cfg.reply_cooldown || 12;
  document.getElementById("cfgCdpUrl").value = cfg.cdp_url || "";
  document.getElementById("cfgBannedWords").value = cfg.banned_words || "";
  document.getElementById("cfgOnlyChat").checked = !!cfg.only_chat;

  // Tab 2: 语音引擎与音色 API
  const provider = cfg.tts_provider || "edge";
  const mode = cfg.tts_mode || "preset";
  setSelectedRadio("cfgTtsProvider", provider);
  setSelectedRadio("cfgTtsMode", mode);

  populateSelectOptions(
    document.getElementById("cfgEdgeVoice"),
    latestState.voices || [],
    cfg.tts_voice
  );
  document.getElementById("cfgEdgeRate").value = cfg.tts_rate || "+8%";

  const mimoVoices = getMimoVoices(latestState);
  const mimoSelected = isMimoPresetVoice(cfg.tts_api_voice, latestState)
    ? cfg.tts_api_voice
    : "mimo_default";
  populateSelectOptions(
    document.getElementById("cfgMimoVoice"),
    mimoVoices,
    mimoSelected
  );

  const openaiVoiceDefault =
    provider === "openai_compat"
      ? cfg.tts_api_voice || "alloy"
      : cfg.tts_api_voice && !isMimoPresetVoice(cfg.tts_api_voice, latestState)
        ? cfg.tts_api_voice
        : "alloy";
  document.getElementById("cfgOpenaiVoice").value = openaiVoiceDefault;

  document.getElementById("cfgTtsBaseUrl").value =
    cfg.tts_api_base_url || "https://api.xiaomimimo.com/v1";

  const ttsKeyInput = document.getElementById("cfgTtsApiKey");
  ttsKeyInput.value = "";
  if (cfg.has_tts_api_key) {
    const masked = cfg.tts_api_key_masked || "****";
    ttsKeyInput.placeholder = `已配置: ${masked}（留空保持不变）`;
    document.getElementById("ttsApiKeyHint").textContent = `当前已配置 (${masked})`;
  } else {
    ttsKeyInput.placeholder = "输入 API Key（如 sk-...）";
    document.getElementById("ttsApiKeyHint").textContent = "尚未配置密钥";
  }

  document.getElementById("cfgTtsModel").value = cfg.tts_model || "";
  document.getElementById("cfgTtsOutputFormat").value = cfg.tts_output_format || "wav";
  document.getElementById("cfgTtsFallbackEdge").checked = cfg.tts_fallback_edge !== false;
  document.getElementById("cfgTtsVoicePrompt").value = cfg.tts_voice_prompt || "";
  document.getElementById("cfgTtsStylePrompt").value = cfg.tts_style_prompt || "";
  document.getElementById("cfgTtsSpeed").value =
    cfg.tts_speed !== undefined && cfg.tts_speed !== null ? cfg.tts_speed : 1.0;

  selectedRefAudioId = cfg.tts_ref_audio_id || "";
  renderTtsReferences();
  syncTtsModalVisibility();

  setStatusMessage("ttsRefUploadStatus", "", "muted");
  setStatusMessage("ttsPreviewStatus", "", "muted");
  switchSettingsTab(defaultTab);

  document.getElementById("settingsModal").classList.remove("hidden");
}

function closeSettings() {
  stopPreviewAudio();
  document.getElementById("settingsModal").classList.add("hidden");
}

async function saveSettingsModal() {
  const saveBtn = document.getElementById("saveSettingsBtn");
  const ttsPatch = collectTtsFormConfig({ forSave: true });
  const patch = {
    llm_base_url: document.getElementById("cfgBaseUrl").value.trim(),
    llm_api_key: document.getElementById("cfgApiKey").value.trim(),
    llm_model: document.getElementById("cfgModel").value.trim(),
    bot_nickname: document.getElementById("cfgBotNick").value.trim(),
    reply_cooldown: Number(document.getElementById("cfgCooldown").value || 12),
    cdp_url: document.getElementById("cfgCdpUrl").value.trim(),
    banned_words: document.getElementById("cfgBannedWords").value.trim(),
    only_chat: document.getElementById("cfgOnlyChat").checked,
    ...ttsPatch,
  };

  if (saveBtn) saveBtn.disabled = true;
  try {
    await apiPost("/api/config", patch);
    closeSettings();
  } catch (e) {
    alert("保存设置失败：" + e.message);
  } finally {
    if (saveBtn) saveBtn.disabled = false;
  }
}

if (typeof window.douyinDesktop?.openDataDir === "function") {
  markAudioUnlocked();
  document.getElementById("cdpSettings").classList.add("hidden");
  const button = document.getElementById("desktopDataDirBtn");
  button.classList.remove("hidden");
  button.addEventListener("click", async () => {
    try {
      await window.douyinDesktop.openDataDir();
    } catch (error) {
      window.alert(error.message);
    }
  });
}
if (typeof window.douyinDesktop?.openProduct === "function") {
  const openProductBtn = document.getElementById("openProductBtn");
  openProductBtn.classList.remove("hidden");
  openProductBtn.addEventListener("click", async () => {
    try {
      await window.douyinDesktop.openProduct(document.getElementById("productUrlInput").value.trim());
    } catch (error) {
      document.getElementById("genStatusText").textContent = "❌ " + error.message;
    }
  });
  window.douyinDesktop.onProductExtracted(async (product) => {
    // The login guidance request may still be returning when the user clicks the toolbar.
    while (scriptGeneration) await scriptGeneration;
    await generateScript(product);
  });
}
if (typeof window.douyinDesktop?.getDouyinAuth === "function") {
  const applyDouyinAuth = (state) => {
    douyinAuthKnown = true;
    douyinLoggedIn = Boolean(state && state.loggedIn);
    if (douyinLoggedIn) {
      douyinBannerDismissed = false;
      douyinBannerReason = "";
    } else if (latestState &&
      (latestState.room_status === "connected" || latestState.room_status === "connecting") &&
      !douyinBannerDismissed && !douyinBannerReason) {
      douyinBannerReason = "room_connected";
    }
    updateDouyinAuthUi();
  };
  const authBtn = document.getElementById("desktopDouyinAuthBtn");
  if (authBtn) {
    authBtn.classList.remove("hidden");
    authBtn.addEventListener("click", async () => {
      try {
        closeSettings();
        if (douyinLoggedIn) {
          await window.douyinDesktop.switchDouyinAccount();
        } else {
          await window.douyinDesktop.openDouyinLogin();
        }
      } catch (error) {
        window.alert(error.message);
      }
    });
  }
  const bannerBtn = document.getElementById("douyinLoginBannerBtn");
  if (bannerBtn) {
    bannerBtn.addEventListener("click", async () => {
      try {
        await window.douyinDesktop.openDouyinLogin();
      } catch (error) {
        window.alert(error.message);
      }
    });
  }
  const dismissBtn = document.getElementById("douyinLoginBannerDismiss");
  if (dismissBtn) {
    dismissBtn.addEventListener("click", () => {
      douyinBannerDismissed = true;
      douyinBannerReason = "";
      updateDouyinAuthUi();
    });
  }
  window.douyinDesktop.onDouyinAuth(applyDouyinAuth);
  window.douyinDesktop.getDouyinAuth().then(applyDouyinAuth).catch(() => {});
}
connectWS();
