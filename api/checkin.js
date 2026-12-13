// Vercel Serverless Function - self check-in from the QR on the attendance slide.
//
//   POST /api/checkin { id }   id = the mobile number or email used to apply
//
// Marks the doctor present for the module that is running TODAY (Asia/Kolkata),
// only on the session day, from 9 am until 90 minutes after the session ends.
// Only paid participants can be marked. The organiser's register at
// /attendance?admin=1 still works as before and can correct anything.
//
// Env vars: SUPABASE_URL, SUPABASE_SERVICE_KEY

const SB_URL = process.env.SUPABASE_URL;
const SB_KEY = process.env.SUPABASE_SERVICE_KEY;

async function sb(path, init = {}) {
  return fetch(`${SB_URL}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: SB_KEY,
      Authorization: "Bearer " + SB_KEY,
      "Content-Type": "application/json",
      ...(init.headers || {})
    }
  });
}

function istNow() {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false
  }).formatToParts(new Date());
  const g = (t) => parts.find((p) => p.type === t).value;
  return { date: `${g("year")}-${g("month")}-${g("day")}`, minutes: Number(g("hour")) * 60 + Number(g("minute")) };
}

const toMin = (t, dflt) => {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(t || ""));
  return m ? Number(m[1]) * 60 + Number(m[2]) : dflt;
};
const digits10 = (s) => String(s || "").replace(/\D/g, "").slice(-10);

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  if (!SB_URL || !SB_KEY) return res.status(503).json({ error: "Check-in is not configured." });

  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch { body = {}; } }
  const raw = String((body && body.id) || "").trim();
  if (!raw) return res.status(400).json({ error: "Please type your mobile number or email." });

  const isEmail = raw.includes("@");
  const phone = isEmail ? "" : digits10(raw);
  const email = isEmail ? raw.toLowerCase() : "";
  if (!isEmail && phone.length !== 10) return res.status(400).json({ error: "Please type your 10 digit mobile number, or your email." });

  // Which module is running today?
  const now = istNow();
  const rMod = await sb(`schedule?select=module_no,title,session_date,start_time,end_time,status&session_date=eq.${now.date}`);
  const mods = rMod.ok ? await rMod.json() : [];
  const mod = mods.find((m) => m.status !== "cancelled");
  if (!mod) return res.status(409).json({ error: "There is no CASPIAN session today. Check-in opens on the day of a module." });
  const opens = 9 * 60;
  const closes = toMin(mod.end_time, 13 * 60) + 90;
  if (now.minutes < opens) return res.status(409).json({ error: "Check-in opens at 9 am on the day of the session." });
  if (now.minutes > closes) return res.status(409).json({ error: "Check-in for today has closed. Please tell Dr Khizer's team." });

  // Find the doctor among paid participants.
  const rApp = await sb("applications?select=id,salutation,full_name,phone,email&status=eq.paid");
  if (!rApp.ok) return res.status(500).json({ error: "Could not read the participant list. Please try again." });
  const apps = await rApp.json();
  const match = apps.filter((a) =>
    isEmail ? String(a.email || "").trim().toLowerCase() === email : digits10(a.phone) === phone
  );
  if (!match.length) {
    return res.status(404).json({ error: "We could not find a paid CASPIAN participant with this. Use the mobile number or email you applied with, or tell Dr Khizer's team." });
  }
  const doc = match[0];

  const r = await sb("attendance?on_conflict=module_no,application_id", {
    method: "POST",
    headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify([{
      module_no: mod.module_no,
      application_id: doc.id,
      present: true,
      sat_with_batch: 1,
      note: "Self check-in (QR)",
      marked_at: new Date().toISOString()
    }])
  });
  if (!r.ok) return res.status(500).json({ error: "Could not save your attendance. Please try again." });

  const name = String(doc.full_name || "").trim().replace(/^\.+/, "");
  return res.status(200).json({
    ok: true,
    name: `${doc.salutation || "Dr"} ${name}`.trim(),
    module_no: mod.module_no,
    title: mod.title
  });
}
