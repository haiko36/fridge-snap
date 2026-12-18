import Anthropic from "https://cdn.jsdelivr.net/npm/@anthropic-ai/sdk@1.17.0/+esm";

const MODEL = "claude-opus-5-5";
const KEY_STORE = "fridgesnap.key";
const LIST_STORE = "fridgesnap.list";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} },
};

// ---------- state ----------
let ingredients = [];
try { ingredients = JSON.parse(store.get(LIST_STORE) || "[]"); } catch {}
let recipes = [];
let addMode = false;      // true = next photo adds to the list instead of replacing it
let facing = "environment";
let stream = null;
let pendingShot = null;   // photo waiting for a key to be entered

const saveList = () => store.set(LIST_STORE, JSON.stringify(ingredients));

// ---------- Claude ----------
let client = null;
function getClient() {
  const key = store.get(KEY_STORE);
  if (!key) return null;
  if (!client || client.apiKey !== key) client = new Anthropic({ apiKey: key, dangerouslyAllowBrowser: true });
  return client;
}

async function askClaude(content, schema, effort) {
  const c = getClient();
  if (!c) throw new Error("NO_KEY");
  const res = await c.beta.messages.create({
    model: MODEL,
    max_tokens: 16000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort, format: { type: "json_schema", schema } },
    messages: [{ role: "user", content }],
  });
  if (res.stop_reason === "refusal") throw new Error("Claude declined this request. Try a different photo.");
  if (res.stop_reason === "max_tokens") throw new Error("The answer was cut short. Please try again.");
  const text = res.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  return JSON.parse(text);
}

function errText(e) {
  if (e?.message === "NO_KEY") return "Add your Claude API key first.";
  if (e instanceof Anthropic.AuthenticationError) return "Your API key was rejected. Tap Key to check it.";
  if (e instanceof Anthropic.PermissionDeniedError) return "This key isn't allowed to use Claude. Check it in the Claude Console.";
  if (e instanceof Anthropic.RateLimitError) return "Too many requests right now. Wait a moment and try again.";
  if (e instanceof Anthropic.APIConnectionError) return "Couldn't reach Claude. Check your internet connection.";
  if (e instanceof Anthropic.APIError) {
    const m = e.error?.error?.message || e.message || "";
    if (/credit balance/i.test(m)) return "Your Claude account is out of credits. Add some under Billing in the Claude Console.";
    return "Claude returned an error: " + m;
  }
  if (e instanceof SyntaxError) return "Couldn't read Claude's answer. Please try again.";
  return e?.message || String(e);
}

const INGREDIENT_SCHEMA = {
  type: "object",
  properties: {
    ingredients: {
      type: "array",
      items: {
        type: "object",
        properties: { name: { type: "string" }, qty: { type: "string" } },
        required: ["name", "qty"],
        additionalProperties: false,
      },
    },
    note: { type: "string" },
  },
  required: ["ingredients", "note"],
  additionalProperties: false,
};

const RECIPE_SCHEMA = {
  type: "object",
  properties: {
    recipes: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          minutes: { type: "integer" },
          difficulty: { type: "string", enum: ["Easy", "Medium", "Hard"] },
          servings: { type: "integer" },
          summary: { type: "string" },
          uses: { type: "array", items: { type: "string" } },
          missing: { type: "array", items: { type: "string" } },
          steps: { type: "array", items: { type: "string" } },
        },
        required: ["name", "minutes", "difficulty", "servings", "summary", "uses", "missing", "steps"],
        additionalProperties: false,
      },
    },
  },
  required: ["recipes"],
  additionalProperties: false,
};

// ---------- camera ----------
async function startCamera() {
  stopCamera();
  $("shutter").disabled = true;
  $("frozen").hidden = true;
  if (!navigator.mediaDevices?.getUserMedia) {
    camMsg("This browser can't use the camera here. Open the app in Chrome over https.");
    return;
  }
  camMsg("Starting camera…");
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: facing }, width: { ideal: 1920 }, height: { ideal: 1440 } },
    });
    const v = $("video");
    v.srcObject = stream;
    await v.play().catch(() => {});
    camMsg("");
    $("shutter").disabled = false;
  } catch (e) {
    camMsg(e?.name === "NotAllowedError"
      ? "Camera permission is off. Allow the camera for this app in your phone's settings, then reopen it."
      : "Couldn't start the camera: " + (e?.message || e));
  }
}
function stopCamera() {
  if (stream) stream.getTracks().forEach((t) => t.stop());
  stream = null;
}
function camMsg(t) { $("camMsg").textContent = t; $("camMsg").hidden = !t; }

function grabFrame() {
  const v = $("video");
  const w = v.videoWidth, h = v.videoHeight;
  if (!w || !h) return null;
  const k = Math.min(1, 1400 / Math.max(w, h));
  const cv = $("canvas");
  cv.width = Math.round(w * k);
  cv.height = Math.round(h * k);
  cv.getContext("2d").drawImage(v, 0, 0, cv.width, cv.height);
  return cv.toDataURL("image/jpeg", 0.85);
}

async function takePhoto() {
  const dataUrl = grabFrame();
  if (!dataUrl) return;
  $("frozen").src = dataUrl;
  $("frozen").hidden = false;
  if (!getClient()) { pendingShot = dataUrl; openSheet(); return; }
  await identify(dataUrl);
}

async function identify(dataUrl) {
  $("busy").hidden = false;
  $("busyText").textContent = "Looking for ingredients…";
  try {
    const out = await askClaude([
      { type: "image", source: { type: "base64", media_type: "image/jpeg", data: dataUrl.split(",")[1] } },
      { type: "text", text:
        "You are a kitchen assistant. List every distinct food item or cooking ingredient you can identify in this photo " +
        "(produce, meat, fish, dairy, eggs, bread, packaged foods, sauces, condiments, spices, drinks used in cooking). " +
        "Ignore non-food objects. Read packaging labels where you can. Use common grocery names, e.g. \"Eggs\", \"Red onion\", \"Greek yogurt\". " +
        "Give an approximate visible quantity in qty, or an empty string if unsure. " +
        "Put a short note in note only if the photo has no food or is too dark or blurry; otherwise leave note empty." },
    ], INGREDIENT_SCHEMA, "low");
    const found = (out.ingredients || []).filter((x) => x.name?.trim()).map((x) => ({ name: x.name.trim(), qty: (x.qty || "").trim() }));
    if (addMode) {
      for (const f of found) if (!ingredients.some((g) => g.name.toLowerCase() === f.name.toLowerCase())) ingredients.push(f);
    } else {
      ingredients = found;
    }
    addMode = false;
    recipes = [];
    saveList();
    $("thumb").src = dataUrl;
    $("thumb").hidden = false;
    showResults(found.length ? (out.note || "") : (out.note || "No food spotted in that photo. Try again closer up, or add items by hand."));
  } catch (e) {
    $("frozen").hidden = true;
    camMsg(errText(e));
    setTimeout(() => { if ($("camMsg").textContent === errText(e)) camMsg(""); }, 6000);
  } finally {
    $("busy").hidden = true;
  }
}

// ---------- results ----------
function showResults(msg) {
  stopCamera();
  $("camScreen").classList.remove("on");
  $("resScreen").classList.add("on");
  $("resScreen").scrollTop = 0;
  say(msg || "");
  render();
}
function showCamera() {
  $("resScreen").classList.remove("on");
  $("camScreen").classList.add("on");
  $("listBtn").hidden = !ingredients.length;
  startCamera();
}

function render() {
  $("resNote").textContent = ingredients.length
    ? "Tap × to remove anything wrong, or add what Claude missed."
    : "Nothing on your list yet.";
  $("chips").innerHTML = ingredients.length
    ? ingredients.map((g, i) => `<span class="chip">${esc(g.name)}${g.qty ? ` <small>${esc(g.qty)}</small>` : ""}<button type="button" data-i="${i}" aria-label="Remove ${esc(g.name)}">×</button></span>`).join("")
    : '<span class="empty">Snap a photo or type items in.</span>';
  $("recipeBtn").disabled = !ingredients.length;
  $("recHead").hidden = !recipes.length;
  $("recipes").innerHTML = recipes.map((r) => `<article class="rc">
    <h3>${esc(r.name)}</h3>
    <div class="meta"><span><b>${esc(r.minutes)} min</b></span><span>${esc(r.difficulty)}</span><span>Serves ${esc(r.servings)}</span></div>
    <p>${esc(r.summary)}</p>
    <p class="have"><b>Uses:</b> ${esc(r.uses.join(", "))}</p>
    <p class="need"><b>${r.missing.length ? "You'll also need:" : "Nothing else needed"}</b> ${esc(r.missing.join(", "))}</p>
    <details><summary>Method</summary><ol>${r.steps.map((s) => `<li>${esc(s)}</li>`).join("")}</ol></details>
  </article>`).join("");
}
function say(t) { $("resMsg").textContent = t; $("resMsg").hidden = !t; }

async function suggest() {
  if (!ingredients.length) return;
  if (!getClient()) { openSheet(); return; }
  const btn = $("recipeBtn");
  btn.disabled = true; btn.textContent = "Thinking up recipes…"; say("");
  try {
    const have = ingredients.map((g) => g.name + (g.qty ? ` (${g.qty})` : "")).join(", ");
    const out = await askClaude([{ type: "text", text:
      `You are a practical home cook. Suggest 4 to 6 recipes that make good use of these ingredients: ${have}.\n` +
      ($("staples").checked
        ? "Assume common pantry staples are available (oil, salt, pepper, butter, flour, sugar, garlic, basic dried spices, stock cubes).\n"
        : "Assume no pantry staples beyond what is listed; anything else needed goes in missing.\n") +
      `Diet: ${$("diet").value}. Time limit: ${$("time").value}.\n` +
      "Prefer recipes that use the most listed items and need the fewest extras; best match first. " +
      "uses lists the listed ingredients the recipe uses; missing lists other ingredients needed. Give 4 to 8 clear, concise steps." }],
      RECIPE_SCHEMA, "medium");
    recipes = out.recipes || [];
    render();
    if (!recipes.length) say("No recipes came back. Try again or change the list.");
    else $("recHead").scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (e) {
    say(errText(e));
  } finally {
    btn.textContent = "Suggest recipes";
    btn.disabled = !ingredients.length;
  }
}

// ---------- key sheet ----------
function openSheet() {
  $("keyInput").value = "";
  $("keyMsg").hidden = true;
  $("keyForget").hidden = !store.get(KEY_STORE);
  $("sheet").hidden = false;
  setTimeout(() => $("keyInput").focus(), 50);
}
function closeSheet() {
  $("sheet").hidden = true;
  if (pendingShot) { pendingShot = null; $("frozen").hidden = true; }
}

// ---------- events ----------
$("shutter").addEventListener("click", takePhoto);
$("flipBtn").addEventListener("click", () => { facing = facing === "environment" ? "user" : "environment"; startCamera(); });
$("listBtn").addEventListener("click", () => showResults(""));
$("keyBtn").addEventListener("click", openSheet);
$("backBtn").addEventListener("click", () => { addMode = false; showCamera(); });
$("moreBtn").addEventListener("click", () => { addMode = true; showCamera(); });
$("recipeBtn").addEventListener("click", suggest);

$("chips").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-i]");
  if (!b) return;
  ingredients.splice(+b.dataset.i, 1);
  saveList(); render();
});
$("addForm").addEventListener("submit", (e) => {
  e.preventDefault();
  for (const n of $("addInput").value.split(",").map((s) => s.trim()).filter(Boolean))
    if (!ingredients.some((g) => g.name.toLowerCase() === n.toLowerCase())) ingredients.push({ name: n, qty: "" });
  $("addInput").value = "";
  saveList(); render();
});

$("keyForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const k = $("keyInput").value.trim();
  if (!/^sk-ant-/.test(k)) { $("keyMsg").textContent = "That doesn't look like a Claude API key (it starts with sk-ant-)."; $("keyMsg").hidden = false; return; }
  store.set(KEY_STORE, k);
  client = null;
  $("sheet").hidden = true;
  if (pendingShot) { const s = pendingShot; pendingShot = null; await identify(s); }
});
$("keyCancel").addEventListener("click", closeSheet);
$("keyForget").addEventListener("click", () => { store.set(KEY_STORE, null); client = null; closeSheet(); });

document.addEventListener("visibilitychange", () => {
  if (document.hidden) stopCamera();
  else if ($("camScreen").classList.contains("on") && $("busy").hidden) startCamera();
});

// ---------- start ----------
$("listBtn").hidden = !ingredients.length;
if (!store.get(KEY_STORE)) openSheet();
startCamera();

if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
