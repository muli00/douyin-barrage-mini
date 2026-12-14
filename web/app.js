let ws = null;
let audioUnlocked = false;
let latestState = null;
let editorsLoaded = false;
let voiceSelectSignature = "";
let selectedRefAudioId = "";
let playingRefId = "";
let scriptGeneration = null;
const platforms = { douyin: "抖音", kuaishou: "快手" };
const auth = { douyin: {}, kuaishou: {} };
const drafts = {};
const urlInput = document.getElementById("liveUrlInput");
let selectedPlatform = "douyin";
let sourceFilter = "all";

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

const themeButton = document.getElementById("themeButton");
const generatorToggle = document.getElementById("generatorToggle");
const workspace = document.querySelector(".workspace");
const narrow = matchMedia("(max-width: 899px)");
const unread = document.getElementById("unread");
const feed = document.getElementById("eventFeed");
let feedFilter = "all";
let unreadCount = 0;

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  themeButton.title = theme === "dark" ? "切换至浅色主题" : "切换至深色主题";
}
applyTheme(document.documentElement.dataset.theme);
window.douyinDesktop?.onTheme?.(applyTheme);
themeButton.addEventListener("click", async () => {
  if (window.douyinDesktop?.toggleTheme) {
    try {
      await window.douyinDesktop.toggleTheme();
    } catch (error) {
      alert(error.message);
    }
    return;
  }
  const theme = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  applyTheme(theme);
  try { localStorage.setItem("douyin_director_theme", theme); } catch { /* Storage disabled. */ }
});

function setGeneratorOpen(open) {
  generatorToggle.setAttribute("aria-expanded", open);
  document.getElementById("generatorBody").hidden = !open;
}
try {
  const saved = localStorage.getItem("douyin_generator_open");
  setGeneratorOpen(saved === null ? !matchMedia("(max-height: 540px) and (max-width: 899px)").matches : saved === "true");
} catch { /* Default to expanded. */ }
generatorToggle.addEventListener("click", () => {
  const open = generatorToggle.getAttribute("aria-expanded") !== "true";
  setGeneratorOpen(open);
  try { localStorage.setItem("douyin_generator_open", open); } catch { /* Storage disabled. */ }
});

function resetUnread() {
  unreadCount = 0;
  unread.hidden = true;
}

function showPane(name) {
  workspace.dataset.pane = name;
  document.querySelectorAll(".pane-switch button").forEach((button) => {
    button.setAttribute("aria-pressed", button.dataset.pane === name);
  });
  if (name === "monitor") resetUnread();
}
document.querySelectorAll(".pane-switch button").forEach((button) => {
  button.addEventListener("click", () => showPane(button.dataset.pane));
});
narrow.addEventListener("change", resetUnread);

function isFiltered(row) {
  return (feedFilter !== "all" && row.dataset.group !== feedFilter) ||
    (sourceFilter !== "all" && row.dataset.platform !== sourceFilter);
}
document.querySelectorAll("[data-filter]").forEach((button) => {
  button.addEventListener("click", () => {
    feedFilter = button.dataset.filter;
    for (const tab of document.querySelectorAll("[data-filter]")) {
      tab.setAttribute("aria-pressed", tab === button);
    }
    for (const row of feed.children) row.hidden = isFiltered(row);
    feed.scrollTop = 0;
  });
});
document.getElementById("clearFeed").addEventListener("click", () => {
  feed.replaceChildren();
  resetUnread();
});

function updateEditorStats() {
  const pitch = document.getElementById("pitchEditor").value;
  const knowledge = document.getElementById("knowledgeEditor").value;
  const lines = pitch.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith("#"));
  const count = text => Array.from(text.replace(/\s/g, "")).length;
  document.getElementById("pitchStats").textContent = lines.length + " 句 · " + count(lines.join("")) + " 字";
  document.getElementById("knowledgeStats").textContent = count(knowledge) + " 字";
}
for (const editor of document.querySelectorAll(".tab-body textarea")) {
  editor.addEventListener("input", updateEditorStats);
  editor.addEventListener("keydown", (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      if (!event.repeat) saveScripts();
    }
  });
}
updateEditorStats();

audioEl.onended = () => notifyAudioEnded();
audioEl.onerror = () => notifyAudioEnded();

if (previewAudioEl) {
  previewAudioEl.onended = () => onPreviewAudioStopped();
  previewAudioEl.onerror = () => onPreviewAudioStopped();
}

function notifyAudioEnded() {
  const card = document.getElementById("nowSpeakingCard");
  if (card.classList.contains("qa") || card.classList.contains("pitch")) {
    card.classList.remove("qa", "pitch");
    document.getElementById("speakingBadge").textContent = "语音待命";
    document.getElementById("speakingText").textContent = "等待下一条播报…";
    renderPitchList(renderedLines, -1);
  }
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
      "[尚未点击右上角激活声音] " + (data.text || "");
    setTimeout(() => notifyAudioEnded(), 1200);
  }
}

function markAudioUnlocked() {
  audioUnlocked = true;
  const btn = document.getElementById("unlockAudioBtn");
  btn.title = "声音已激活";
  btn.className = "btn unlocked";
  btn.querySelector("span").textContent = btn.title;
}

function unlockAudio() {
  if (audioUnlocked && !audioEl.paused) return;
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
    let badgeText = "Edge 免费";
    let badgeClass = "provider-edge";
    let badgeTitle = "当前使用免费 Edge TTS，点击配置语音引擎与音色 API";

    if (provider === "mimo") {
      badgeClass = "provider-mimo";
      if (mode === "voicedesign") {
        badgeText = "MiMo·提示词音色";
        badgeTitle = cfg.tts_voice_prompt
          ? `MiMo 提示词定制音色：${cfg.tts_voice_prompt}`
          : "MiMo 提示词定制音色（点击配置）";
      } else if (mode === "voiceclone") {
        const ref = (s.tts_references || []).find((r) => r.id === cfg.tts_ref_audio_id);
        badgeText = ref ? `MiMo·克隆(${ref.name})` : "MiMo·克隆音色";
        badgeTitle = ref
          ? `MiMo 声音克隆 · 当前参考音频：${ref.name}`
          : "MiMo 参考音频克隆（点击上传或选择参考音频）";
      } else {
        badgeText = "MiMo·预设";
        badgeTitle = "小米 MiMo TTS 预设音色模式（点击配置风格提示词与参数）";
      }
    } else if (provider === "openai_compat") {
      badgeClass = "provider-openai";
      badgeText = cfg.tts_api_voice
        ? `OpenAI · ${cfg.tts_api_voice}`
        : "OpenAI API";
      badgeTitle = "通用 OpenAI 兼容 TTS 接口（点击配置）";
    }

    badge.className = `tts-engine-badge ${badgeClass}`;
    badge.querySelector("span").textContent = badgeText;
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

// Keep the rows and scroll position across unrelated state updates.
let renderedLines = [];
let activeRow = null;

function renderPitchList(lines, activeIndex) {
  const box = document.getElementById("pitchList");
  if (!box.childElementCount || lines.length !== renderedLines.length ||
      lines.some((line, index) => line !== renderedLines[index])) {
    renderedLines = lines;
    document.getElementById("pitchCount").textContent = lines.length;
    box.innerHTML = lines.map((line, idx) => `
      <div class="pitch-item">
        <span class="pitch-no">${String(idx + 1).padStart(2, "0")}</span>
        <span>${esc(line)}</span>
        <button title="从此句播" onclick="jumpPitch(${idx})">
          <svg class="icon" aria-hidden="true"><use href="#i-play"/></svg><span>从此句播</span>
        </button>
      </div>`).join("") || '<div class="muted">暂无口播稿，可在上方生成，或前往「编辑口播稿」添加。</div>';
  }
  const next = lines.length ? box.children[activeIndex] : null;
  if (next === activeRow) return;
  activeRow?.classList.remove("active");
  activeRow?.style.removeProperty("--progress");
  activeRow = next;
  if (activeRow) {
    activeRow.classList.add("active");
    activeRow.scrollIntoView({ block: "nearest" });
  }
}

audioEl.addEventListener("timeupdate", () => {
  if (activeRow && audioEl.duration && document.getElementById("nowSpeakingCard").classList.contains("pitch")) {
    activeRow.style.setProperty("--progress", (audioEl.currentTime / audioEl.duration * 100) + "%");
  }
});

const eventLabels = {
  chat: "弹幕", gift: "送礼", like: "点赞", follow: "关注", member: "进房", stats: "在线",
  voice_qa: "语音插播", text_reply: "公屏回复", system: "系统", error: "异常",
};

function appendEvent(ev, history = false) {
  const div = document.createElement("div");
  div.className = "ev-row";
  const kind = ev.kind || "system";
  const interaction = ["chat", "gift", "like", "follow", "member", "stats"].includes(kind);
  div.dataset.group = interaction ? "chat" : ["voice_qa", "text_reply"].includes(kind) ? "ai" : "system";
  div.dataset.platform = ev.platform || "";
  div.dataset.kind = kind;
  const source = ev.platform ? `<span class="source">${esc(platforms[ev.platform])}</span>` : "";
  div.hidden = isFiltered(div);
  div.innerHTML = `
    <time>${esc(ev.ts)}</time>
    <span class="ev-tag">${esc(eventLabels[kind] || kind)}</span>
    <div>${source}<strong>${esc(ev.title)}</strong>${ev.detail ? " · " + esc(ev.detail) : ""}</div>
  `;
  feed.prepend(div);
  if (!history && !div.hidden && narrow.matches && workspace.dataset.pane === "scripts") {
    unread.hidden = false;
    unread.textContent = ++unreadCount > 99 ? "99+" : unreadCount;
  }
  while (feed.children.length > 100) {
    feed.removeChild(feed.lastChild);
  }
  if (!history && ev.kind === "error" && auth[ev.platform]?.loggedIn === false &&
      /弹幕输入框|登录状态|公屏发送失败/.test(ev.title + ev.detail)) {
    auth[ev.platform].dismissed = false;
    auth[ev.platform].warning = "公屏发送失败，请先扫码登录";
    renderRooms();
  }
}

function isDual() {
  return latestState?.config.live_mode === "dual";
}

function filterSource(key) {
  sourceFilter = key;
  for (const tab of document.querySelectorAll("[data-source]")) {
    tab.setAttribute("aria-pressed", tab.dataset.source === key);
  }
  for (const row of feed.children) row.hidden = isFiltered(row);
  feed.scrollTop = 0;
}

function selectPlatform(key) {
  selectedPlatform = key;
  const cfg = latestState?.config || {};
  const stored = key === "douyin" ? cfg.live_url : cfg.kuaishou_live_url;
  urlInput.value = drafts[key] ?? (stored === "https://live.douyin.com/" ? "" : stored || "");
  renderRooms();
}

function renderRooms() {
  if (!latestState) return;
  const dual = isDual();
  document.body.classList.toggle("dual", dual);
  const labels = { idle: "未连接", connecting: "连接中", connected: "监听中", error: "失败" };
  const errors = [];
  const rooms = latestState.rooms;
  // In single mode the connected room stays on air until Connect is pressed.
  const current = Object.keys(rooms).find((key) => ["connecting", "connected"].includes(rooms[key].room_status));
  for (const [key, name] of Object.entries(platforms)) {
    const room = rooms[key];
    const status = room.room_status;
    const badge = document.getElementById(key + "Badge");
    badge.hidden = !dual && key !== (current || selectedPlatform);
    badge.className = `room-badge ${status}`;
    const label = window.douyinDesktop && status === "connected"
      ? (room.desktop_capturing ? "已捕获" : "等待弹幕") : labels[status];
    badge.textContent = name + " " + label;
    if (status === "error" && room.room_error) errors.push(name + " · " + room.room_error);

    const state = auth[key];
    const banner = document.getElementById(key + "LoginBanner");
    const active = status === "connected" || status === "connecting";
    const visible = state.loggedIn === false && !state.dismissed && (active || state.warning) &&
      (dual || active || (!current && key === selectedPlatform));
    banner.classList.toggle("hidden", !visible);
    banner.classList.toggle("urgent", !!state.warning);
    document.getElementById(key + "LoginBannerText").textContent =
      name + " · " + (state.warning || "登录后可接收完整弹幕并发言");
    document.getElementById(key + "AuthBtn").textContent = (state.loggedIn ? "切换" : "登录") + name + "账号";
  }
  const err = document.getElementById("errorBanner");
  err.textContent = errors.join(" ｜ ");
  err.classList.toggle("hidden", !errors.length);
  for (const button of document.querySelectorAll("[data-live-mode]")) {
    button.setAttribute("aria-pressed", button.dataset.liveMode === latestState.config.live_mode);
  }
  for (const button of document.querySelectorAll("button[data-platform]")) {
    button.setAttribute("aria-pressed", button.dataset.platform === selectedPlatform);
  }
  window.douyinDesktop?.setLiveState?.(latestState.config.live_mode, selectedPlatform);
}

for (const button of document.querySelectorAll("[data-source]")) {
  button.onclick = () => filterSource(button.dataset.source);
}
for (const button of document.querySelectorAll("button[data-platform]")) {
  button.onclick = () => selectPlatform(button.dataset.platform);
}
for (const button of document.querySelectorAll("[data-live-mode]")) {
  button.onclick = async () => {
    const live_mode = button.dataset.liveMode;
    if (live_mode === latestState?.config.live_mode) return;
    try {
      await apiPost("/api/config", { live_mode, selected_platform: selectedPlatform });
    } catch (e) {
      alert(e.message);
    }
  };
}
function pastedPlatform(value) {
  if (/\bwww\.douyin\.com\/[^\s]*[?&]live_web_rid=/i.test(value)) return "douyin";
  return value.match(/(?<![\w./@-])(?:https?:\/\/)?(?:live|v)\.(douyin|kuaishou)\.com(?=[:/?#\s]|$)/i)?.[1].toLowerCase();
}

urlInput.addEventListener("paste", (event) => {
  const text = event.clipboardData?.getData("text") || "";
  const key = pastedPlatform(text);
  if (!key) return;
  event.preventDefault();
  drafts[key] = text.trim();
  selectPlatform(key);
});
urlInput.addEventListener("input", () => {
  const key = pastedPlatform(urlInput.value) || selectedPlatform;
  drafts[key] = urlInput.value;
  if (key !== selectedPlatform) selectPlatform(key);
});

function applyState(s) {
  const first = !latestState;
  const modeChanged = latestState?.config.live_mode !== s.config.live_mode;
  const selectionChanged = latestState?.selected_platform !== s.selected_platform;
  latestState = s;
  const cfg = s.config || {};
  if (modeChanged) {
    document.getElementById("cfgLiveMode").value = cfg.live_mode;
    filterSource("all");
    document.getElementById("sendTarget").value = "all";
  }
  if (first || selectionChanged || modeChanged) selectPlatform(s.selected_platform);
  else renderRooms();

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

  const isQa = document.getElementById("nowSpeakingCard").classList.contains("qa");
  renderPitchList(s.pitch_lines || [], !isQa && speakingPitch ? s.active_pitch_index : -1);

  if (!editorsLoaded) {
    document.getElementById("pitchEditor").value = s.pitch_raw || "";
    document.getElementById("knowledgeEditor").value = s.knowledge || "";
    updateEditorStats();
    editorsLoaded = true;
  }
}

function connectWS() {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  ws = new WebSocket(`${proto}//${location.host}/ws`);

  ws.onopen = () => {
    document.getElementById("wsDot").className = "dot online";
    document.getElementById("wsDot").title = document.getElementById("wsStatusText").textContent = "后台在线";
  };

  ws.onclose = () => {
    document.getElementById("wsDot").className = "dot";
    document.getElementById("wsDot").title = document.getElementById("wsStatusText").textContent = "后台重连中…";
    setTimeout(connectWS, 2000);
  };

  ws.onmessage = (ev) => {
    const data = JSON.parse(ev.data);
    if (data.type === "state") {
      if (Array.isArray(data.recent_events)) {
        document.getElementById("eventFeed").innerHTML = "";
        resetUnread();
        data.recent_events.forEach((item) => appendEvent(item, true));
      }
      applyState(data);
    } else if (data.type === "event") {
      appendEvent(data);
    } else if (data.type === "speak") {
      document.getElementById("qaQueueCount").textContent =
        data.qa_queue_size || 0;
      if (latestState) {
        renderPitchList(latestState.pitch_lines || [], data.kind === "qa" ? -1 : data.active_pitch_index);
      }
      const card = document.getElementById("nowSpeakingCard");
      const badge = document.getElementById("speakingBadge");
      if (data.kind === "qa") {
        card.className = "panel speaking-card qa";
        badge.textContent = `语音插播答疑 · @${data.meta.nickname}`;
      } else {
        card.className = "panel speaking-card pitch";
        badge.textContent = `循环讲品 (${data.meta.line_no}/${data.meta.total_lines})`;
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
    const result = await apiPost("/api/room/connect", { live_url, platform: selectedPlatform });
    const key = result.state.selected_platform;
    drafts[key] = result.state.rooms[key].active_url;
    selectPlatform(key);
  } catch (e) {
    alert(e.message);
  }
}

async function disconnectRoom() {
  try {
    await apiPost("/api/room/disconnect", isDual() ? { platform: selectedPlatform } : {});
  } catch (e) {
    alert(e.message);
  }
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
    if (patch.text_reply_enabled && auth[selectedPlatform].loggedIn === false) {
      auth[selectedPlatform].dismissed = false;
      auth[selectedPlatform].warning = "请先登录助播账号再开启公屏打字";
      renderRooms();
    }
  } catch (e) {
    alert(e.message);
  }
}

function showGenerationStatus(summary, detail = "") {
  const status = document.getElementById("genStatusText");
  const message = document.getElementById("genDetail");
  status.textContent = summary;
  status.title = detail || summary;
  message.textContent = detail;
  message.hidden = !detail;
}

function generateScript(product) {
  showPane("scripts");
  setGeneratorOpen(true);
  if (!scriptGeneration) {
    scriptGeneration = requestScript(product).finally(() => { scriptGeneration = null; });
  }
  return scriptGeneration;
}

async function requestScript(product) {
  const btn = document.getElementById("genScriptBtn");
  btn.disabled = true;
  showGenerationStatus("正在生成口播稿…");
  try {
    const data = await apiPost("/api/script/generate", {
      product_url: product?.url || document.getElementById("productUrlInput").value,
      extra_notes: document.getElementById("extraNotesInput").value,
      ...(product && { extracted_title: product.title, extracted_text: product.text }),
    });
    if (data.needs_login) {
      showGenerationStatus("需要登录", data.detail);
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
    showGenerationStatus(`已生成 ${(data.pitch_lines || []).length} 句 · ${data.product_title}`);
  } catch (e) {
    showGenerationStatus("生成失败", e.message);
  } finally {
    updateEditorStats();
    btn.disabled = false;
  }
}

async function saveScripts() {
  const pitch_raw = document.getElementById("pitchEditor").value;
  const knowledge = document.getElementById("knowledgeEditor").value;
  try {
    await apiPost("/api/script/save", { pitch_raw, knowledge });
  } catch (error) {
    alert("保存失败：" + error.message);
    return;
  }
  const msg = "已保存并生效";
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
    const target = isDual() ? document.getElementById("sendTarget").value : "all";
    await apiPost("/api/voice/control", { action, text, target });
    input.value = "";
  } catch (e) {
    alert(e.message);
  }
}

/* ==================== 设置弹窗与 TTS 配置 ==================== */

const settingsModal = document.getElementById("settingsModal");
const backgroundControls = document.querySelectorAll("body > :is(header, section, main, .auth-banner)");
let previewSequence = 0;
let previousFocus;
settingsModal.addEventListener("click", (event) => {
  if (event.target === settingsModal) closeSettings();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !event.isComposing && !settingsModal.classList.contains("hidden")) closeSettings();
});

function switchSettingsTab(tabName) {
  settingsModal.querySelector(".modal-body").scrollTop = 0;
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
              <svg class="icon" aria-hidden="true"><use href="#i-${isPlaying ? "stop" : "play"}"/></svg>
              ${isPlaying ? "停止" : "播放原声"}
            </button>
            <button
              type="button"
              class="btn danger sm"
              data-ref-id="${safeId}"
              onclick="deleteTtsReference(this.dataset.refId)"
            >
              <svg class="icon" aria-hidden="true"><use href="#i-trash"/></svg> 删除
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
    setStatusMessage("ttsRefUploadStatus", "请先选择一个 WAV 或 MP3 参考音频文件", "err");
    return;
  }

  const lowerName = (file.name || "").toLowerCase();
  const isWav = lowerName.endsWith(".wav");
  const isMp3 = lowerName.endsWith(".mp3");
  if (!isWav && !isMp3) {
    setStatusMessage("ttsRefUploadStatus", "仅支持 .wav 或 .mp3 格式的音频文件", "err");
    return;
  }

  if (file.size === 0) {
    setStatusMessage("ttsRefUploadStatus", "所选音频文件为空，请重新选择", "err");
    return;
  }

  if (file.size > MAX_REF_FILE_BYTES) {
    setStatusMessage(
      "ttsRefUploadStatus",
      `文件过大 (${formatBytes(file.size)})，参考音频需不超过 7 MB`,
      "err"
    );
    return;
  }

  uploadBtn.disabled = true;
  setStatusMessage("ttsRefUploadStatus", "正在上传并校验参考音频...", "muted");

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
      `上传成功并已选中「${(res.reference && res.reference.name) || customName}」`,
      "ok"
    );
  } catch (e) {
    setStatusMessage("ttsRefUploadStatus", `上传失败：${e.message}`, "err");
  } finally {
    uploadBtn.disabled = false;
  }
}

function stopPreviewAudio() {
  // A response arriving after the modal closes must not start playing.
  previewSequence++;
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
      `播放参考音频失败：${err.message || "浏览器阻止了播放"}`,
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
    setStatusMessage("ttsRefUploadStatus", "已删除参考音频", "muted");
  } catch (e) {
    setStatusMessage("ttsRefUploadStatus", `删除失败：${e.message}`, "err");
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
    setStatusMessage("ttsPreviewStatus", "请先输入一段试听文本", "err");
    return;
  }

  const config_override = collectTtsFormConfig({ forSave: false });

  if (config_override.tts_provider === "mimo" && config_override.tts_mode === "voicedesign" && !config_override.tts_voice_prompt) {
    setStatusMessage("ttsPreviewStatus", "提示词定制音色模式必须填写「音色描述提示词」", "err");
    return;
  }
  if (config_override.tts_provider === "mimo" && config_override.tts_mode === "voiceclone" && !config_override.tts_ref_audio_id) {
    setStatusMessage("ttsPreviewStatus", "克隆音色模式请先上传并选中一条参考音频", "err");
    return;
  }

  stopPreviewAudio();
  const sequence = previewSequence;
  btn.disabled = true;
  setStatusMessage("ttsPreviewStatus", "正在请求语音合成并准备试听...", "muted");

  try {
    const res = await apiPost("/api/tts/preview", {
      text,
      config_override,
    });

    if (sequence !== previewSequence) return;
    if (!res.ok) {
      setStatusMessage(
        "ttsPreviewStatus",
        `试听失败：${res.error || "合成服务返回异常"}`,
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
      `试听中 · 引擎: ${res.provider || config_override.tts_provider}${modePart}${modelPart}${msPart}`,
      "ok"
    );

    await previewAudioEl.play();
  } catch (e) {
    if (sequence !== previewSequence) return;
    onPreviewAudioStopped();
    setStatusMessage("ttsPreviewStatus", `试听失败：${e.message}`, "err");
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
  document.getElementById("cfgLiveMode").value = cfg.live_mode || "single";
  document.getElementById("cfgKsBotNick").value = cfg.kuaishou_bot_nickname || "";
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

  previousFocus = document.activeElement;
  for (const element of backgroundControls) element.inert = true;
  settingsModal.classList.remove("hidden");
  settingsModal.querySelector(".modal-tab.active").focus();
}

function closeSettings() {
  stopPreviewAudio();
  settingsModal.classList.add("hidden");
  for (const element of backgroundControls) element.inert = false;
  previousFocus?.focus();
}

async function saveSettingsModal() {
  const saveBtn = document.getElementById("saveSettingsBtn");
  const ttsPatch = collectTtsFormConfig({ forSave: true });
  const patch = {
    llm_base_url: document.getElementById("cfgBaseUrl").value.trim(),
    llm_api_key: document.getElementById("cfgApiKey").value.trim(),
    llm_model: document.getElementById("cfgModel").value.trim(),
    live_mode: document.getElementById("cfgLiveMode").value,
    selected_platform: selectedPlatform,
    kuaishou_bot_nickname: document.getElementById("cfgKsBotNick").value.trim(),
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
      showGenerationStatus("无法打开商品页", error.message);
    }
  });
  window.douyinDesktop.onProductExtracted(async (product) => {
    showPane("scripts");
    setGeneratorOpen(true);
    // The login guidance request may still be returning when the user clicks the toolbar.
    while (scriptGeneration) await scriptGeneration;
    await generateScript(product);
  });
}
const desktop = window.douyinDesktop;
if (desktop?.getAuth) {
  function applyAuth(state) {
    auth[state.platform] = { loggedIn: state.loggedIn };
    renderRooms();
  }
  desktop.onAuth(applyAuth);
  desktop.onSelectPlatform(selectPlatform);
  for (const key of Object.keys(platforms)) {
    const manage = document.getElementById(key + "AuthBtn");
    manage.classList.remove("hidden");
    manage.onclick = () => {
      closeSettings();
      const action = auth[key].loggedIn ? desktop.switchAccount(key) : desktop.openLogin(key);
      action.catch((e) => alert(e.message));
    };
    document.getElementById(key + "LoginBannerBtn").onclick = () =>
      desktop.openLogin(key).catch((e) => alert(e.message));
    document.getElementById(key + "LoginBannerDismiss").onclick = () => {
      auth[key].dismissed = true;
      renderRooms();
    };
    desktop.getAuth(key).then(applyAuth).catch(console.error);
  }
}
connectWS();
