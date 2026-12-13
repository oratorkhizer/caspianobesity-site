// Vercel Serverless Function - the CASPIAN plate tool.
//
// Doctors of the course (signed in at /me, cookie co_sess) build a personal
// food plan for one patient in a minute; the patient gets a card at /c/<code>
// in English, Urdu, Hindi or Telugu and checks in once a week from it.
//
//   GET  /api/plate?do=me                      signed-in doctor (or 401)
//   POST /api/plate?do=voice   {audio, mediaType, lang}  -> transcript + extracted story
//   POST /api/plate?do=extract {text}                    -> extracted story from typed notes
//   POST /api/plate?do=save    {plan}                    -> { code, url }
//   GET  /api/plate?do=list                              -> the doctor's patients + check-ins
//   POST /api/plate?do=archive {code}
//   GET  /api/plate?do=card&c=<code>                     -> public card (no patient name, no phone)
//   POST /api/plate?do=checkin {c, swap1, swap2, protein, weight, note}
//   POST /api/plate?do=myth    {myth, heard_as, region}  -> doctor adds a myth they hear
//   POST /api/plate?do=batch   {key}                     -> admin: swaps kept across the batch
//
// AI: Vercel AI Gateway, authenticated with the deployment's OIDC token
// (x-vercel-oidc-token header), or AI_GATEWAY_API_KEY if one is ever set.
// Transcription openai/gpt-4o-transcribe; extraction anthropic/claude-sonnet-5.5.
//
// Env vars: SUPABASE_URL, SUPABASE_SERVICE_KEY, SIGNIN_PEPPER, ADMIN_KEY
import crypto from "crypto";

const SB_URL = process.env.SUPABASE_URL;
const SB_KEY = process.env.SUPABASE_SERVICE_KEY;
const PEPPER = process.env.SIGNIN_PEPPER || "";
const ADMIN_KEY = process.env.ADMIN_KEY;
const FACULTY_KEY = process.env.PLATE_FACULTY_KEY || "";
// Faculty (course organiser and teachers) are not applicants, so they use a passcode instead of /me sign-in.
const FACULTY = { id: null, faculty: true, salutation: "Dr", full_name: "Khizer Hussain Junaidy", qualification: "Diabetologist & Bariatric Physician", council: "", registration_no: "", workplace: "Caspian Healthcare", city: "Hyderabad" };
const GATEWAY = "https://ai-gateway.vercel.sh";
const STT_MODEL = "openai/gpt-4o-transcribe";
const LLM_MODEL = "anthropic/claude-sonnet-5.5";

const SWAP_KEYS = ["chai", "late_biryani", "rice_heap", "fried_snacks", "sweets", "drinks", "maida",
  "no_protein_breakfast", "late_heavy_dinner", "oil", "night_shift", "feasts"];
const SWAP_PRIORITY = { chai: 9, late_biryani: 10, rice_heap: 8, fried_snacks: 7, sweets: 6, drinks: 7, maida: 5,
  no_protein_breakfast: 8, late_heavy_dinner: 6, oil: 5, night_shift: 9, feasts: 4 };
const DRUG_KEYS = ["insulin", "sulfonylurea", "sglt2", "glp1", "metformin", "steroid", "antipsychotic", "antidepressant", "antiepileptic", "other_weight_gain"];
const FLAG_KEYS = ["binge", "guilt", "restriction", "purging", "pregnancy", "breastfeeding", "low_mood"];
const LANGS = ["en", "ur", "hi", "te"];

// ---------------------------------------------------------------------------
function sha(s) { return crypto.createHash("sha256").update(s).digest("hex"); }
function body(req) {
  if (!req.body) return {};
  if (typeof req.body === "string") { try { return JSON.parse(req.body || "{}"); } catch { return {}; } }
  return req.body;
}
function sameOrigin(req) {
  const o = req.headers.origin;
  if (!o) return true;
  try { const h = new URL(o).host; return h === req.headers.host || h === req.headers["x-forwarded-host"]; } catch { return false; }
}
function safeEqual(a, b) {
  try { const A = Buffer.from(String(a || "")), B = Buffer.from(String(b || "")); return A.length === B.length && crypto.timingSafeEqual(A, B); }
  catch { return false; }
}
function clip(v, n) { return String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, n); }
function num(v, lo, hi) { const n = Number(v); return Number.isFinite(n) && n >= lo && n <= hi ? n : null; }
function sbHeaders(extra) { return Object.assign({ apikey: SB_KEY, Authorization: "Bearer " + SB_KEY, "Content-Type": "application/json" }, extra || {}); }
async function sbGet(path) {
  const r = await fetch(`${SB_URL}/rest/v1/${path}`, { headers: sbHeaders() });
  if (!r.ok) throw new Error(`read ${path.split("?")[0]} ${r.status}`);
  return r.json();
}
async function sbInsert(table, row, ret) {
  const r = await fetch(`${SB_URL}/rest/v1/${table}`, {
    method: "POST", headers: sbHeaders({ Prefer: ret ? "return=representation" : "return=minimal" }), body: JSON.stringify(row),
  });
  if (!r.ok) throw new Error(`insert ${table} ${r.status} ${await r.text().catch(() => "")}`);
  return ret ? r.json() : null;
}
async function sbPatch(path, patch) {
  const r = await fetch(`${SB_URL}/rest/v1/${path}`, { method: "PATCH", headers: sbHeaders({ Prefer: "return=minimal" }), body: JSON.stringify(patch) });
  if (!r.ok) throw new Error(`patch ${path.split("?")[0]} ${r.status}`);
}
async function sbRpc(fn, args) {
  const r = await fetch(`${SB_URL}/rest/v1/rpc/${fn}`, { method: "POST", headers: sbHeaders(), body: JSON.stringify(args) });
  if (!r.ok) throw new Error(`rpc ${fn} ${r.status}`);
  return r.json();
}

// Same session rules as /api/me: cookie co_sess, only the email the device proved.
function cookieToken(req) {
  for (const part of String(req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === "co_sess") {
      const v = decodeURIComponent(part.slice(i + 1).trim());
      return /^[A-Za-z0-9_-]{40,60}$/.test(v) ? v : "";
    }
  }
  return "";
}
async function currentDoctor(req) {
  const fk = String(req.headers["x-plate-key"] || "");
  if (fk && ((ADMIN_KEY && safeEqual(fk, ADMIN_KEY)) || (FACULTY_KEY && safeEqual(fk, FACULTY_KEY)))) return FACULTY;
  const token = cookieToken(req);
  if (!token || !PEPPER) return null;
  const th = sha(`${PEPPER}:session:${token}`);
  const rows = await sbGet(`co_sessions?token_hash=eq.${th}&revoked_at=is.null&select=id,app_id,last_seen_at,proved_email&limit=1`);
  const s = rows[0];
  if (!s || !s.proved_email) return null;
  if (Date.now() - new Date(s.last_seen_at).getTime() > 180 * 86400e3) return null;
  const proved = String(s.proved_email).toLowerCase();
  const people = (await sbRpc("co_person_rows", { p_phone10: null, p_email: proved }))
    .filter((p) => String(p.email || "").toLowerCase() === proved);
  const best = people.find((p) => p.status === "paid");
  if (!best) return null; // the plate tool is for doctors with a confirmed seat
  const app = (await sbGet(`applications?id=eq.${best.id}&select=id,salutation,full_name,qualification,council,registration_no,workplace,city,phone,status&limit=1`))[0];
  return app || null;
}
function doctorDisplay(app) {
  const name = clip(app.full_name, 80).replace(/^((dr|doctor)\.?\s+)+/i, "");
  return {
    name: "Dr " + name.split(" ").map((w) => (w.length > 1 && (w === w.toUpperCase() || w === w.toLowerCase()) ? w[0].toUpperCase() + w.slice(1).toLowerCase() : w)).join(" "),
    qualification: clip(app.qualification, 60),
    reg: app.registration_no ? clip(`${app.council || ""} Reg. No. ${app.registration_no}`, 80).trim() : "",
    clinic: clip([app.workplace, app.city].filter(Boolean).join(", "), 100),
  };
}

// ---------------------------------------------------------------------------
// The numbers. Kept on the server so the card and the dashboard always agree.
function computePlan(p) {
  const w = num(p.weight_kg, 25, 300), h = num(p.height_cm, 120, 220);
  if (!w || !h) return { error: "Please enter the weight (kg) and height (cm)." };
  const m = h / 100, bmi = w / (m * m);
  const ref = bmi >= 30 ? Math.round(25 * m * m) : Math.round(w);
  const kidney = ["normal", "reduced", "unknown"].includes(p.kidney) ? p.kidney : "unknown";
  let lo, hi;
  if (kidney === "normal") { lo = Math.round(1.2 * ref); hi = Math.round(1.6 * ref); }
  else if (kidney === "reduced") { lo = hi = Math.round(0.8 * ref); }
  else { lo = Math.round(1.0 * ref); hi = Math.round(1.2 * ref); }
  const meal = Math.round((lo + hi) / 2 / 3);
  const drugs = (Array.isArray(p.drugs) ? p.drugs : []).filter((d) => DRUG_KEYS.includes(d));
  const flags = (Array.isArray(p.flags) ? p.flags : []).filter((f) => FLAG_KEYS.includes(f));
  const habits = (Array.isArray(p.habits) ? p.habits : []).filter((k) => SWAP_KEYS.includes(k));
  let swaps = (Array.isArray(p.swaps) ? p.swaps : []).filter((k) => SWAP_KEYS.includes(k));
  if (!swaps.length) swaps = habits.slice().sort((a, b) => SWAP_PRIORITY[b] - SWAP_PRIORITY[a]);
  swaps = Array.from(new Set(swaps)).slice(0, 2);
  const safety = [];
  if (drugs.includes("insulin") || drugs.includes("sulfonylurea")) safety.push("On insulin or a sulfonylurea: lower the dose before any fasting or very-low-carb plan, or expect hypoglycaemia.");
  if (drugs.includes("sglt2")) safety.push("On an SGLT2 inhibitor: no very-low-carb diet and no long fasts (euglycaemic DKA, glucose below about 250 mg/dL).");
  if (flags.includes("pregnancy") || flags.includes("breastfeeding")) safety.push("Pregnant or breastfeeding: no calorie restriction plan; protect intake and involve the obstetrician.");
  if (flags.some((f) => ["binge", "guilt", "restriction", "purging"].includes(f))) safety.push("Signs of disordered eating: keep the plan kind and flexible, no very-low-calorie diet, and involve a dietitian and psychiatrist or psychologist.");
  if (flags.includes("low_mood")) safety.push("Low mood mentioned: screen for depression and do not stop any psychiatric medicine on your own.");
  if (kidney === "reduced") safety.push("Kidney function reduced: protein set at about 0.8 g/kg of reference weight; involve the dietitian.");
  if (kidney === "unknown") safety.push("eGFR and urine ACR not known: protein kept at 1.0 to 1.2 g/kg until they are checked.");
  if (drugs.some((d) => ["steroid", "antipsychotic", "antidepressant", "antiepileptic", "other_weight_gain"].includes(d))) safety.push("A weight-gaining medicine is listed: never stop it alone; talk to the prescriber about weight-neutral options.");
  if (swaps.length < 2) return { error: "Please pick two swaps (or tick the patient's habits so the tool can suggest them)." };
  return {
    bmi: Math.round(bmi * 10) / 10, ref, kidney, lo, hi, meal,
    goal5: Math.round(w * 0.05 * 10) / 10, goal10: Math.round(w * 0.1 * 10) / 10,
    drugs, flags, habits, swaps, safety,
  };
}

function newCode() {
  const A = "abcdefghjkmnpqrstuvwxyz23456789";
  const b = crypto.randomBytes(8);
  let s = "";
  for (let i = 0; i < 7; i++) s += A[b[i] % A.length];
  return s;
}

// ---------------------------------------------------------------------------
// AI Gateway
function gatewayToken(req) {
  return String(req.headers["x-vercel-oidc-token"] || process.env.AI_GATEWAY_API_KEY || process.env.VERCEL_OIDC_TOKEN || "");
}
async function transcribe(req, b64, mediaType, lang) {
  const token = gatewayToken(req);
  if (!token) throw new Error("no-ai");
  const r = await fetch(`${GATEWAY}/v4/ai/transcription-model`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "ai-gateway-protocol-version": "0.0.1",
      "ai-transcription-model-specification-version": "4",
      "ai-model-id": STT_MODEL,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      audio: b64, mediaType,
      providerOptions: { openai: {
        language: { ur: "ur", hi: "hi", te: "te", en: "en" }[lang] || undefined,
        prompt: "A patient in Hyderabad describes what they eat in a day: chai, biryani, rice, roti, dal, salan, idli, dosa, Irani chai, Osmania biscuits, haleem, mirchi bajji, dawat, iftar.",
      } },
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`stt ${r.status} ${JSON.stringify(j).slice(0, 200)}`);
  return String(j.text || "").trim();
}

const EXTRACT_PROMPT = `You help an Indian doctor (Hyderabad) turn what a patient with obesity said about their eating into a short, structured food history.
The patient may speak Urdu, Hindi, Telugu, English or a mix. Use only what was said. Do not invent.
Reply with ONE JSON object and nothing else, with these keys:
"habits": array, any of ${JSON.stringify(SWAP_KEYS)} that clearly apply
  (chai = sweet chai 2+ times a day; late_biryani = biryani or heavy meal after 10 pm; rice_heap = rice fills most of the plate;
   fried_snacks = fried snacks most evenings; sweets = sweets most days; drinks = juice or cold drinks most days; maida = bread/naan/bakery often;
   no_protein_breakfast = breakfast with almost no protein; late_heavy_dinner = big late dinner then sleep; oil = lots of oil/ghee;
   night_shift = works night shifts and eats on shift; feasts = frequent weddings or dawats),
"diet": "veg" | "egg" | "nonveg" | null,
"chai_per_day": number or null,
"meals": array of up to 6 short English strings, one per eating time, e.g. "9 am: 2 parathas, sweet chai",
"protein_estimate_g": rough grams of protein per day from what was described, number or null,
"style": "rule" if they like fixed rules (e.g. nothing after 8 pm), "count" if they like counting, or null,
"drugs": array, any of ${JSON.stringify(DRUG_KEYS)} mentioned,
"flags": array, any of ${JSON.stringify(FLAG_KEYS)} that the words suggest (binge = loss-of-control eating; guilt = guilt or shame after eating; restriction = cutting out whole food groups or skipping meals to control weight; purging; pregnancy; breastfeeding; low_mood),
"suggested_swaps": the two habits from "habits" whose change would help most and that this person can keep,
"summary": 2 or 3 short plain English sentences for the doctor,
"ask_next": up to 3 short questions the doctor should still ask (missing facts).`;

async function extract(req, text) {
  const token = gatewayToken(req);
  if (!token) throw new Error("no-ai");
  const r = await fetch(`${GATEWAY}/v1/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: LLM_MODEL,
      max_tokens: 1200,
      temperature: 0,
      messages: [{ role: "system", content: EXTRACT_PROMPT }, { role: "user", content: `What the patient said:\n"""${text.slice(0, 6000)}"""` }],
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`llm ${r.status} ${JSON.stringify(j).slice(0, 200)}`);
  const out = String((j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || "");
  const m = out.match(/\{[\s\S]*\}/);
  if (!m) throw new Error("llm-shape");
  const x = JSON.parse(m[0]);
  const pick = (arr, allowed) => (Array.isArray(arr) ? arr.filter((k) => allowed.includes(k)) : []);
  return {
    habits: pick(x.habits, SWAP_KEYS),
    diet: ["veg", "egg", "nonveg"].includes(x.diet) ? x.diet : null,
    chai_per_day: num(x.chai_per_day, 0, 30),
    meals: (Array.isArray(x.meals) ? x.meals : []).slice(0, 6).map((s) => clip(s, 140)),
    protein_estimate_g: num(x.protein_estimate_g, 0, 400),
    style: ["rule", "count"].includes(x.style) ? x.style : null,
    drugs: pick(x.drugs, DRUG_KEYS),
    flags: pick(x.flags, FLAG_KEYS),
    suggested_swaps: pick(x.suggested_swaps, SWAP_KEYS).slice(0, 2),
    summary: clip(x.summary, 600),
    ask_next: (Array.isArray(x.ask_next) ? x.ask_next : []).slice(0, 3).map((s) => clip(s, 160)),
  };
}

// ---------------------------------------------------------------------------
export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  const action = String((req.query && req.query.do) || "");
  if (!SB_URL || !SB_KEY) return res.status(503).json({ ok: false, message: "The plate tool is not set up on the server yet." });
  if (req.method === "POST" && !sameOrigin(req)) return res.status(403).json({ ok: false, message: "Please use caspianobesity.com." });

  try {
    // ---------- public: the patient card ----------
    if (action === "card" && req.method === "GET") {
      const c = String((req.query && req.query.c) || "").toLowerCase();
      if (!/^[a-z2-9]{7}$/.test(c)) return res.status(404).json({ ok: false });
      const p = (await sbGet(`plate_plans?code=eq.${c}&archived=eq.false&select=id,code,patient_label,diet,kidney,swaps,protein_low,protein_high,protein_per_meal,goal5_kg,goal10_kg,card_lang,extracted,created_at&limit=1`))[0];
      if (!p) return res.status(404).json({ ok: false });
      const checks = await sbGet(`plate_checkins?plan_id=eq.${p.id}&select=day_no,swap1,swap2,protein,weight_kg,created_at&order=created_at.asc`);
      sbInsert("plate_card_views", { plan_id: p.id }).catch(() => {});
      const d = (p.extracted && p.extracted.doctor) || {};
      return res.status(200).json({
        ok: true, code: p.code, first: clip(p.patient_label, 40), diet: p.diet, kidney: p.kidney, swaps: p.swaps,
        lo: p.protein_low, hi: p.protein_high, meal: p.protein_per_meal, goal5: p.goal5_kg, goal10: p.goal10_kg,
        lang: p.card_lang, doctor: { name: d.name || "", qualification: d.qualification || "", reg: d.reg || "", clinic: d.clinic || "", phone: d.phone || "" },
        created: p.created_at, checkins: checks,
      });
    }
    if (action === "checkin" && req.method === "POST") {
      const b = body(req);
      const c = String(b.c || "").toLowerCase();
      if (!/^[a-z2-9]{7}$/.test(c)) return res.status(404).json({ ok: false });
      const p = (await sbGet(`plate_plans?code=eq.${c}&archived=eq.false&select=id,created_at&limit=1`))[0];
      if (!p) return res.status(404).json({ ok: false });
      const recent = await sbGet(`plate_checkins?plan_id=eq.${p.id}&select=created_at&order=created_at.desc&limit=1`);
      if (recent[0] && Date.now() - new Date(recent[0].created_at).getTime() < 20 * 3600e3) {
        return res.status(429).json({ ok: false, message: "Already sent today. Please check in again next week." });
      }
      const ok3 = (v) => (["kept", "some", "not"].includes(v) ? v : null);
      const day = Math.max(0, Math.round((Date.now() - new Date(p.created_at).getTime()) / 86400e3));
      await sbInsert("plate_checkins", {
        plan_id: p.id, day_no: day, swap1: ok3(b.swap1), swap2: ok3(b.swap2),
        protein: ["yes", "mostly", "no"].includes(b.protein) ? b.protein : null,
        weight_kg: num(b.weight, 25, 300), note: clip(b.note, 500) || null,
      });
      return res.status(200).json({ ok: true });
    }

    // ---------- admin: the batch view ----------
    if (action === "batch" && req.method === "POST") {
      if (!ADMIN_KEY || !safeEqual(body(req).key, ADMIN_KEY)) return res.status(401).json({ ok: false, message: "Wrong passcode." });
      const plans = await sbGet(`plate_plans?archived=eq.false&select=id,code,doctor_app_id,owner,swaps,diet,kidney,protein_low,protein_high,goal5_kg,weight_kg,extracted,created_at&order=created_at.desc&limit=2000`);
      const checks = plans.length ? await sbGet(`plate_checkins?select=plan_id,day_no,swap1,swap2,protein,weight_kg,created_at&order=created_at.asc&limit=10000`) : [];
      const myths = await sbGet(`myth_submissions?select=myth,heard_as,region,counter,created_at,doctor_app_id,owner&order=created_at.desc&limit=500`);
      const apps = await sbGet(`applications?status=eq.paid&select=id,full_name`);
      const nameOf = Object.fromEntries(apps.map((a) => [a.id, a.full_name]));
      return res.status(200).json({ ok: true, plans: plans.map((p) => ({ ...p, doctor: nameOf[p.doctor_app_id] || (p.owner === "faculty" ? "Faculty" : ""), extracted: undefined, summary: p.extracted && p.extracted.summary })), checks, myths: myths.map((m) => ({ ...m, doctor: nameOf[m.doctor_app_id] || (m.owner === "faculty" ? "Faculty" : "") })) });
    }

    // ---------- doctor: everything below needs a signed-in course doctor ----------
    const app = await currentDoctor(req);
    if (!app) return res.status(401).json({ ok: false, signedIn: false });
    const me = doctorDisplay(app);

    if (action === "me" && req.method === "GET") {
      return res.status(200).json({ ok: true, doctor: me, faculty: !!app.faculty, aiReady: !!gatewayToken(req) });
    }

    if (action === "voice" && req.method === "POST") {
      const b = body(req);
      const b64 = String(b.audio || "");
      if (b64.length < 2000) return res.status(400).json({ ok: false, message: "The recording is too short. Please record again." });
      if (b64.length > 4_000_000) return res.status(413).json({ ok: false, message: "The recording is too long. Please keep it under 3 minutes." });
      const mediaType = /^audio\/[a-z0-9.+-]+/i.test(String(b.mediaType || "")) ? String(b.mediaType).split(";")[0] : "audio/webm";
      const lang = LANGS.includes(b.lang) ? b.lang : "";
      let transcript = "";
      try { transcript = await transcribe(req, b64, mediaType, lang); }
      catch (e) { console.error("[plate] stt", e.message); return res.status(502).json({ ok: false, message: "Could not read the recording. Please type the food story instead.", detail: e.message.slice(0, 120) }); }
      if (!transcript) return res.status(422).json({ ok: false, message: "No speech was heard. Please record again, closer to the phone." });
      let extracted = null;
      try { extracted = await extract(req, transcript); } catch (e) { console.error("[plate] llm", e.message); }
      return res.status(200).json({ ok: true, transcript, extracted });
    }

    if (action === "extract" && req.method === "POST") {
      const text = clip(body(req).text, 6000);
      if (text.length < 15) return res.status(400).json({ ok: false, message: "Please write a little more about what the patient eats." });
      try { return res.status(200).json({ ok: true, extracted: await extract(req, text) }); }
      catch (e) { console.error("[plate] llm", e.message); return res.status(502).json({ ok: false, message: "The helper could not read this just now. Tick the habits by hand below." }); }
    }

    if (action === "save" && req.method === "POST") {
      const b = body(req);
      const calc = computePlan(b);
      if (calc.error) return res.status(400).json({ ok: false, message: calc.error });
      const display = {
        name: clip(b.doctor_name, 80) || me.name, qualification: clip(b.doctor_qualification, 60) || me.qualification,
        reg: me.reg, clinic: clip(b.doctor_clinic, 100) || me.clinic, phone: clip(b.doctor_phone, 20).replace(/[^\d+ ]/g, ""),
      };
      let row = null;
      for (let i = 0; i < 4 && !row; i++) {
        try {
          row = (await sbInsert("plate_plans", {
            code: newCode(), doctor_app_id: app.id, owner: app.faculty ? "faculty" : null,
            patient_label: clip(b.patient_label, 40) || null,
            patient_phone: clip(b.patient_phone, 16).replace(/\D/g, "").slice(-10) || null,
            age: num(b.age, 5, 110), sex: ["m", "f", "o"].includes(b.sex) ? b.sex : null,
            weight_kg: num(b.weight_kg, 25, 300), height_cm: num(b.height_cm, 120, 220),
            diet: ["veg", "egg", "nonveg"].includes(b.diet) ? b.diet : "veg", kidney: calc.kidney,
            drugs: calc.drugs, flags: calc.flags, habits: calc.habits, swaps: calc.swaps,
            story: clip(b.story, 6000) || null, transcript: clip(b.transcript, 8000) || null,
            extracted: { ...(b.extracted && typeof b.extracted === "object" ? b.extracted : {}), doctor: display, calc: { bmi: calc.bmi, ref: calc.ref, safety: calc.safety } },
            protein_low: calc.lo, protein_high: calc.hi, protein_per_meal: calc.meal,
            goal5_kg: calc.goal5, goal10_kg: calc.goal10,
            card_lang: LANGS.includes(b.card_lang) ? b.card_lang : "en",
            doctor_note: clip(b.doctor_note, 400) || null,
          }, true))[0];
        } catch (e) { if (!/23505|duplicate/i.test(e.message)) throw e; }
      }
      if (!row) throw new Error("code collision");
      return res.status(200).json({ ok: true, code: row.code, url: `https://caspianobesity.com/c/${row.code}`, calc });
    }

    if (action === "list" && req.method === "GET") {
      const mine = app.faculty ? "owner=eq.faculty" : `doctor_app_id=eq.${app.id}`;
      const plans = await sbGet(`plate_plans?${mine}&archived=eq.false&select=id,code,patient_label,patient_phone,age,sex,weight_kg,swaps,protein_low,protein_high,goal5_kg,card_lang,created_at&order=created_at.desc&limit=300`);
      const ids = plans.map((p) => p.id);
      const checks = ids.length ? await sbGet(`plate_checkins?plan_id=in.(${ids.join(",")})&select=plan_id,day_no,swap1,swap2,protein,weight_kg,note,created_at&order=created_at.asc`) : [];
      const views = ids.length ? await sbGet(`plate_card_views?plan_id=in.(${ids.join(",")})&select=plan_id,viewed_at&order=viewed_at.desc&limit=2000`) : [];
      return res.status(200).json({ ok: true, plans: plans.map((p) => ({
        ...p, id: undefined,
        checkins: checks.filter((c) => c.plan_id === p.id).map((c) => ({ ...c, plan_id: undefined })),
        lastView: (views.find((v) => v.plan_id === p.id) || {}).viewed_at || null,
      })) });
    }

    if (action === "archive" && req.method === "POST") {
      const c = String(body(req).code || "").toLowerCase();
      if (!/^[a-z2-9]{7}$/.test(c)) return res.status(400).json({ ok: false });
      await sbPatch(`plate_plans?code=eq.${c}&${app.faculty ? "owner=eq.faculty" : `doctor_app_id=eq.${app.id}`}`, { archived: true, updated_at: new Date().toISOString() });
      return res.status(200).json({ ok: true });
    }

    if (action === "myth" && req.method === "POST") {
      const b = body(req);
      const myth = clip(b.myth, 300);
      if (myth.length < 6) return res.status(400).json({ ok: false, message: "Please write the belief as the patient said it." });
      await sbInsert("myth_submissions", { doctor_app_id: app.id, owner: app.faculty ? "faculty" : null, myth, heard_as: clip(b.heard_as, 300) || null, region: clip(b.region, 80) || null, counter: clip(b.counter, 400) || null });
      return res.status(200).json({ ok: true });
    }

    return res.status(404).json({ ok: false, message: "Unknown action" });
  } catch (e) {
    console.error("[plate]", e && e.message);
    return res.status(500).json({ ok: false, message: "Something went wrong. Please try again." });
  }
}
