#!/usr/bin/env node
/* ============================================================================
   THE VELOCITY EDGE — drafts orchestrator (CI entry point)
   Scans drafts/ for pending notes and publishes each one:
     1. If a draft has no --- front-matter and ANTHROPIC_API_KEY is set, run the
        AI formatter (format-draft.mjs --in-place) to structure it.
     2. Publish it (publish-note.mjs): builds /<slug>/index.html, updates posts.js
        and sitemap.xml.
     3. Move the processed draft to drafts/published/.
   Collects the live links into GITHUB_STEP_SUMMARY (when running in Actions).

   Usage:  node scripts/process-drafts.mjs
   ============================================================================ */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const ROOT = process.cwd();
const DRAFTS = path.join(ROOT, "drafts");
const PUBLISHED = path.join(DRAFTS, "published");
const SKIP = new Set(["README.md", "TEMPLATE.md"]);
const hasKey = !!process.env.ANTHROPIC_API_KEY;
// Declared up here (not beside looksJunkTitle) because restitchPending() runs
// near the top and calls looksJunkTitle, which reads MONTHS — a `const` is in
// the temporal dead zone until its line runs, so it must precede that call.
const MONTHS = "january|february|march|april|may|june|july|august|september|october|november|december";

if (!fs.existsSync(DRAFTS)) { console.log("No drafts/ directory — nothing to do."); process.exit(0); }
fs.mkdirSync(PUBLISHED, { recursive: true });

// Tell the workflow what changed: `published` new notes, `changed` = published
// + unpublished (a deletion alone must still be committed and deployed).
const signal = (published, unpublished) => {
  if (process.env.GITHUB_OUTPUT)
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `published=${published}\nchanged=${published + unpublished}\n`);
};

const run = (script, extra = []) =>
  execFileSync("node", [path.join("scripts", script), ...extra], { stdio: ["ignore", "inherit", "inherit"], cwd: ROOT });

// ---- unpublish requests (from the bot's /borrar command) --------------------
// The bot drops a marker file drafts/unpublish/<slug> for each note to remove.
const UNPUB = path.join(DRAFTS, "unpublish");
const unpublished = [];
if (fs.existsSync(UNPUB)) {
  const markers = fs.readdirSync(UNPUB).filter((f) => fs.statSync(path.join(UNPUB, f)).isFile());
  const slugs = [...new Set(markers.map((f) => f.replace(/\.txt$/i, "").replace(/^\/+|\/+$/g, "").trim()).filter(Boolean))];
  if (slugs.length) {
    console.log(`\n━━━ unpublish request: ${slugs.join(", ")} ━━━`);
    try { run("unpublish-note.mjs", slugs); unpublished.push(...slugs); }
    catch (e) { console.error(`✖ unpublish failed: ${e.message}`); }
    for (const f of markers) { try { fs.rmSync(path.join(UNPUB, f)); } catch {} }
  }
}

let pending = fs.readdirSync(DRAFTS)
  .filter((f) => f.endsWith(".md") && !SKIP.has(f))
  .filter((f) => fs.statSync(path.join(DRAFTS, f)).isFile())
  .sort();

// ---- B: re-stitch fragments BEFORE any guard runs --------------------------
// Telegram splits a long paste into several messages. The bot's buffer (A) now
// joins them into one draft, but as a safety net — for drafts from an older bot
// or another channel — reassemble here too, so the guards below judge the whole
// assembled note, not the fragments. Deterministic when the pieces carry a
// `thread`/`part` front-matter; otherwise a same-day heuristic.
pending = restitchPending(pending);

if (!pending.length) {
  console.log(unpublished.length ? `Unpublished ${unpublished.length} note(s); no drafts to publish.` : "No pending drafts.");
  signal(0, unpublished.length);
  process.exit(0);
}

const published = [];
const failed = [];

// Reject drafts whose title is not a real title — a URL, a bare date, a
// masthead line, or a test note. These are the junk the Telegram pipeline
// produces; they must never reach the live site regardless of which bot sent
// them. Returns a reason string when junk, else null.
// A draft set aside goes to drafts/rejected/ with its reason in the
// front-matter ("rejected: …"), which the Telegram bot reads back to Francesco.
function setAside(file, reason) {
  const REJECTED = path.join(DRAFTS, "rejected");
  fs.mkdirSync(REJECTED, { recursive: true });
  const src = fs.readFileSync(path.join(DRAFTS, file), "utf8");
  const out = /^---\n/.test(src) ? src.replace(/^---\n/, `---\nrejected: ${reason}\n`) : `---\nrejected: ${reason}\n---\n\n${src}`;
  fs.writeFileSync(path.join(REJECTED, file), out);
  fs.rmSync(path.join(DRAFTS, file));
}

// The title as a reader sees it (same rule as titleAt_ in the Telegram bot):
// a topic strip ("Global Markets · AI Supercycle · Energy") or a lone label
// line is not the title, and a capitals headline wrapped over two lines
// ("THE AGE OF PERVASIVE" / "INTELLIGENCE") is one title. Repairs drafts sent
// by an older copy of the bot; returns true when it changed the draft.
function repairTitle(file) {
  const src = fs.readFileSync(path.join(DRAFTS, file), "utf8");
  const m = src.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m || !/(^|\n)\s*format\s*:\s*ai\b/i.test(m[1])) return false;
  const get = (k) => ((m[1].match(new RegExp(`(?:^|\\n)${k}\\s*:\\s*(.+)`)) || [])[1] || "").trim();
  const title = get("title");
  const lines = m[2].split("\n");
  const caps = (x) => { const l = x.replace(/[^A-Za-z]/g, ""); return l.length > 0 && l === l.toUpperCase(); };
  const nonEmpty = (k) => { while (k < lines.length && !lines[k].trim()) k++; return k; };
  let newTitle = null, from = 0;
  if ((title.match(/[·•|]/g) || []).length >= 2) {
    // the topic strip was taken as title: the headline is the first short line of the body
    let j = nonEmpty(0);
    if (j < lines.length) {
      const l = lines[j].trim();
      if (l.split(/\s+/).length <= 12 && !/[.!?]$/.test(l) && !/[·•|]/.test(l)) { newTitle = l; from = j + 1; }
    }
  } else if (caps(title) && !title.includes(":")) {
    // a capitals headline cut after its first line: the rest opens the body.
    // ONLY when the TITLE itself is an all-caps fragment (an old-bot raw
    // headline) — never a normal mixed-case title that merely happens to be
    // followed by an all-caps subtitle line in the body (e.g. a note titled
    // "The Inflection Point: ..." whose body opens "THE INTELLIGENCE PREMIUM").
    const k = nonEmpty(0);
    const cont = (lines[k] || "").trim();
    if (cont && caps(cont) && cont.split(/\s+/).length <= 3 && !/[.!?:;]$/.test(cont) && !/[·•|]/.test(cont) &&
        !/^(in focus|gvi|midday pulse|the close|morning brief|the week ahead)$/i.test(cont) &&
        (title + " " + cont).split(/\s+/).length <= 12) { newTitle = `${title} ${cont}`; from = k + 1; }
  }
  if (!newTitle) return false;
  const MINOR = new Set(["a","an","and","as","at","but","by","for","if","in","nor","of","on","or","per","the","to","up","via","vs"]);
  const words = newTitle.toLowerCase().split(/\s+/);
  const tc = words.map((w, i) => (i > 0 && i < words.length - 1 && MINOR.has(w)) ? w
    : (/^(ai|gvi|us|eu|uk|gdp)$/.test(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1))).join(" ");
  const slug = tc.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[’'"]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const fm = m[1].replace(/^title\s*:.*$/m, `title: ${tc}`).replace(/^slug\s*:.*$/m, `slug: ${slug}`);
  fs.writeFileSync(path.join(DRAFTS, file), `---\n${fm}\n---\n\n${lines.slice(from).join("\n").replace(/^\n+/, "")}`);
  console.log(`→ title repaired: ${JSON.stringify(title)} → ${JSON.stringify(tc)} (/${slug}/)`);
  return true;
}

function looksJunkTitle(title) {
  const t = String(title || "").trim();
  if (!t) return "empty title";
  if (/https?:\/\/|chatgpt\.com|libfile_|account_id=/i.test(t)) return "URL as title";
  if (new RegExp("^\\d{1,2}\\s+(" + MONTHS + ")\\s+\\d{4}\\b", "i").test(t)) return "date as title";
  if (new RegExp("^(" + MONTHS + ")\\s+\\d{1,2},?\\s+\\d{4}\\b", "i").test(t)) return "date as title";
  if (/\|\s*fdk\b/i.test(t) || /^the velocity edge\b/i.test(t)) return "masthead as title";
  if (/·.*·.*·/.test(t)) return "section list as title";
  // Same title rules as "Istruzioni per le note" (and the Telegram bot).
  if (/^['’‘`"“”«»]/.test(t)) return "title starts with a quote or apostrophe";
  if (/^(the\s+)?(morning\s+(brief|view|note)|midday(\s+pulse)?|the\s+close|(the\s+)?week\s+ahead|in\s+focus|gvi)$/i.test(t)) return "edition name as title";
  if (/prueba de que est[aá] funcionando|funcionando el publicador/i.test(t)) return "test note";
  // Assistant / editorial meta-commentary that leaked from the drafting tool —
  // never an article title ("I'd Make the Thesis…", "Resolved. I Standardized…",
  // "I've Made the Five Signals…", "Here's the revised…", "Sure, here is…").
  if (/^(i['’](d|ve|ll|m)\b|i\s+(have|would|think|believe|can(not|['’]t)?|made|standardi[sz]ed|suggest|recommend|propose|agree|changed|updated|revised)\b|let['’]?s\b|let me\b|here['’]?s\b|here (is|are)\b|sure[\s,.:!]|certainly\b|of course\b|resolved[\s,.:]|done[\s,.:!]|understood\b|absolutely[\s,.:!]|as (requested|you asked|an ai)\b|to (summari[sz]e|clarify|recap)\b|in summary\b|below (is|are)\b|the following\b|great question\b|thank(s| you)\b|note:|draft:|revis(ed|ion):|updated:)/i.test(t)) return "assistant/editorial text as title";
  // Truncated first word — leading letters dropped on publish ("Nvestor
  // Allocation…", "Porate Benchmark…"). Heuristic blocklist of common finance
  // words missing their first letter(s); upstream (the bot) is the real fix.
  if (/^(nvestor|orporate|porate|ompany|conomy|echnology|overnment|nflation|arket|apital|nalysis|trategy|olicy|iquidity|aluation|nfrastructure|roductivity|nvestment)\b/i.test(t)) return "truncated first word in title";
  // A sentence or a clause from the body taken as the title — the Telegram
  // splitter's signature. A real headline is short and self-contained.
  if (t.split(/\s+/).length > 16 || t.length > 130) return "sentence as title (too long)";
  if (/^(the more|it is|nevertheless|whether|what if|rather than|moreover|furthermore|because|although|while|meanwhile|conversely|however|indeed|thus|hence|therefore|which|who)\b/i.test(t) && !/[:?]$/.test(t)) return "title starts mid-sentence";
  if (/[\s,'’-](a|an|the|and|or|of|to|in|on|for|with|res|inves|internat|assu)$/i.test(t) || /\bno lon$/i.test(t)) return "title ends truncated";
  return null;
}

// ---- same address as a note already online ----------------------------------
// Recurring titles ("Daily Update", "The Next Economy Research Centre", …) give
// the same slug every time. The same text sent again is a duplicate and is set
// aside; a new note gets the date in its address (daily-update-2026-10-12,
// then -2, -3 …), which is also what the Telegram bot announces.
const wordsOf = (t) => new Set(String(t).toLowerCase().replace(/<[^>]+>/g, " ").match(/[a-z]{5,}/g) || []);
function sameText(body, slug) {
  const page = path.join(ROOT, slug, "index.html");
  if (!fs.existsSync(page)) return false;
  const live = wordsOf(fs.readFileSync(page, "utf8")), mine = [...wordsOf(body)];
  return mine.length > 20 && mine.filter((w) => live.has(w)).length / mine.length >= 0.85;
}
function resolveSlug(file) {
  const src = fs.readFileSync(path.join(DRAFTS, file), "utf8");
  const m = src.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) return { ok: true };
  const get = (k) => ((m[1].match(new RegExp(`(?:^|\\n)\\s*${k}\\s*:\\s*(.+)`)) || [])[1] || "").trim();
  const slug = get("slug"), body = m[2];
  if (!slug) return { ok: true };
  const base = slug.replace(/-\d{4}-\d{2}-\d{2}(-\d+)?$/, "");
  for (const s of new Set([base, slug])) if (sameText(body, s)) return { ok: false, reason: `same text as /${s}/, already online` };
  if (!fs.existsSync(path.join(ROOT, slug))) return { ok: true };
  const d = new Date(get("date") + " 12:00 UTC");
  const iso = isNaN(d) ? new Date().toISOString().slice(0, 10) : d.toISOString().slice(0, 10);
  let next = `${base}-${iso}`;
  for (let n = 2; fs.existsSync(path.join(ROOT, next)); n++) next = `${base}-${iso}-${n}`;
  fs.writeFileSync(path.join(DRAFTS, file), src.replace(/^slug\s*:.*$/m, `slug: ${next}`));
  console.log(`→ /${slug}/ already holds another note — this one is published as /${next}/`);
  return { ok: true };
}

// Reassemble split pastes into whole notes before the guards see them.
function restitchPending(list) {
  const readD = (f) => {
    const src = fs.readFileSync(path.join(DRAFTS, f), "utf8").replace(/\r\n/g, "\n");
    const m = src.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
    return { fm: m ? m[1] : "", body: m ? m[2] : src, hasFM: !!m };
  };
  // [ \t] (not \s) after the colon so an empty field ("title:") reads as "",
  // instead of \s swallowing the newline and grabbing the next line's value.
  const fmGet = (fm, k) => ((fm.match(new RegExp(`(?:^|\\n)[ \\t]*${k}[ \\t]*:[ \\t]*(.*)`)) || [])[1] || "").trim();
  const bodyWords = (body) => (body.replace(/^::.*$/gm, " ").match(/[A-Za-z0-9’'-]+/g) || []).length;
  const writeNote = (f, fm, body) => fs.writeFileSync(path.join(DRAFTS, f),
    `---\n${fm.replace(/^\n+|\n+$/g, "")}\n---\n\n${body.replace(/^\n+/, "").trimEnd()}\n`);

  // 1) deterministic: group by `thread`, concatenate by `part`, keep part 1.
  const byThread = {};
  for (const f of list) {
    const d = readD(f); const th = fmGet(d.fm, "thread");
    if (th) (byThread[th] = byThread[th] || []).push({ f, part: parseInt(fmGet(d.fm, "part"), 10) || 0 });
  }
  const consumed = new Set();
  for (const th of Object.keys(byThread)) {
    const grp = byThread[th]; if (grp.length < 2) continue;
    grp.sort((a, b) => a.part - b.part || a.f.localeCompare(b.f));
    const head = readD(grp[0].f);
    const merged = grp.map((g) => readD(g.f).body.trim()).filter(Boolean).join("\n\n");
    const fm = head.fm.replace(/(?:^|\n)[ \t]*(?:thread|part)[ \t]*:.*(?=\n|$)/g, "");
    writeNote(grp[0].f, fm, merged);
    for (let i = 1; i < grp.length; i++) { fs.rmSync(path.join(DRAFTS, grp[i].f)); consumed.add(grp[i].f); }
    console.log(`→ stitched thread ${th}: ${grp.length} parts → ${grp[0].f}`);
  }
  list = list.filter((f) => !consumed.has(f));

  // 2) heuristic: a fragment (no valid title) the same day, right after a full
  //    titled note, is appended to that note instead of becoming its own.
  const dateOf = (f, d) => (f.match(/^(\d{4}-\d{2}-\d{2})/) || [])[1] || fmGet(d.fm, "date");
  const out = [];
  let anchor = null; // { f, date } of the last full titled note
  for (const f of list) {
    const d = readD(f);
    const title = fmGet(d.fm, "title");
    const isFragment = !title || !!looksJunkTitle(title);
    const date = dateOf(f, d);
    if (anchor && isFragment && date && date === anchor.date) {
      const a = readD(anchor.f);
      writeNote(anchor.f, a.fm, `${a.body.trim()}\n\n${d.body.trim()}`);
      fs.rmSync(path.join(DRAFTS, f));
      console.log(`→ appended fragment ${f} into ${anchor.f} (same day, no valid title)`);
      continue;
    }
    out.push(f);
    anchor = (title && !looksJunkTitle(title) && bodyWords(d.body) >= 300) ? { f, date } : null;
  }
  return out;
}

for (const file of pending) {
  const rel = path.join("drafts", file);
  console.log(`\n━━━ processing ${rel} ━━━`);
  try {
    repairTitle(file);
    const norm = fs.readFileSync(path.join(DRAFTS, file), "utf8").replace(/\r\n/g, "\n");
    const fmMatch = norm.match(/^---\n([\s\S]*?)\n---/);
    const hasFM = !!fmMatch;
    // `format: ai` marks a draft that has pinned front-matter (e.g. a known
    // title/slug from the WhatsApp publisher) but whose body still needs the AI
    // to structure it into the site's blocks. Free-form drafts (no front-matter
    // at all) also go through the formatter.
    const wantsAI = hasFM && /(^|\n)\s*format\s*:\s*ai\b/i.test(fmMatch[1]);

    if (!hasFM || wantsAI) {
      if (!hasKey) {
        if (!hasFM) { console.warn(`⚠ ${file} is free-form but ANTHROPIC_API_KEY is not set — skipping.`); failed.push(file); continue; }
        console.warn(`⚠ ${file} requested 'format: ai' but ANTHROPIC_API_KEY is not set — publishing as plain paragraphs.`);
      } else {
        console.log(hasFM ? "→ pinned draft: running AI formatter (title/slug preserved)…" : "→ free-form draft: running AI formatter…");
        try {
          run("format-draft.mjs", [rel, "--in-place"]);
        } catch (e) {
          // A pinned (format: ai) draft already has valid front-matter + a plain
          // body, so it can still publish as plain paragraphs if the AI step
          // fails — never lose a publish over a transient API error. A free-form
          // draft has no usable front-matter yet, so it must fail here.
          if (!hasFM) throw e;
          console.warn(`⚠ AI formatter failed for ${file}; publishing as plain paragraphs. ${e.message}`);
        }
      }
    }

    // ---- guard: never publish a junk draft ----
    const finalFm = fs.readFileSync(path.join(DRAFTS, file), "utf8").match(/^---\n([\s\S]*?)\n---/);
    const titleLine = finalFm ? ((finalFm[1].match(/(?:^|\n)\s*title\s*:\s*(.+)/) || [])[1] || "").trim() : "";
    const junkReason = looksJunkTitle(titleLine);
    if (junkReason) {
      setAside(file, `titolo non valido (${junkReason})`);
      console.warn(`⛔ rejected ${file}: ${junkReason} — title ${JSON.stringify(titleLine)} → drafts/rejected/`);
      failed.push(file);
      continue;
    }

    // ---- guard: reject fragments (a real edition is a full article) ----
    // Telegram splits a long newsletter into several messages; each arrives as
    // its own short draft. A genuine edition runs 600–1,400 words, a fragment
    // well under that. Set the short ones aside (the bot reports back to the
    // author) so one newsletter can no longer explode into a dozen stubs.
    const fragSrc = fs.readFileSync(path.join(DRAFTS, file), "utf8");
    const fragBody = (fragSrc.match(/^---\n[\s\S]*?\n---\n?([\s\S]*)$/) || [, fragSrc])[1];
    const bodyWords = (fragBody.replace(/^::.*$/gm, " ").match(/[A-Za-z0-9’'-]+/g) || []).length;
    if (bodyWords < 300) {
      setAside(file, `nota troppo corta (${bodyWords} parole, probabile frammento)`);
      console.warn(`⛔ set aside ${file}: fragment (${bodyWords} words) → drafts/rejected/`);
      failed.push(file);
      continue;
    }

    const addr = resolveSlug(file);
    if (!addr.ok) {
      setAside(file, `stesso testo di una nota già online (${addr.reason})`);
      console.warn(`⛔ set aside ${file}: ${addr.reason} → drafts/rejected/`);
      failed.push(file);
      continue;
    }

    try {
      run("publish-note.mjs", [rel]);
    } catch (e) {
      // A hard publish failure (missing date/slot, slug already taken, …) is a
      // structural problem with the draft, not a transient one: set it aside so
      // it does not sit in drafts/ and get reprocessed (and re-pay the AI) on
      // every future push.
      setAside(file, `pubblicazione fallita (${String(e.message).slice(0, 120)})`);
      console.warn(`⛔ set aside ${file}: publish-note failed (${e.message}) → drafts/rejected/`);
      failed.push(file);
      continue;
    }

    // capture the slug the publisher just added (top entry of posts.js)
    const posts = fs.readFileSync(path.join(ROOT, "posts.js"), "utf8");
    const slug = (posts.match(/url:\s*"\/([^"]+)"/) || [])[1] || "";
    if (slug) published.push({ file, slug, url: `https://fdkempowernet.com/${slug}/` });

    fs.renameSync(path.join(DRAFTS, file), path.join(PUBLISHED, file));
    console.log(`✓ archived → drafts/published/${file}`);
  } catch (e) {
    console.error(`✖ failed on ${file}: ${e.message}`);
    failed.push(file);
  }
}

/* ---- summary (GitHub Actions job summary + stdout) ----------------------- */
const lines = [];
lines.push("## 📰 The Velocity Edge — publish run\n");
if (published.length) {
  lines.push(`Published **${published.length}** note(s):\n`);
  for (const p of published) lines.push(`- [${p.slug}](${p.url}) — from \`${p.file}\``);
} else {
  lines.push("No new notes were published.");
}
if (failed.length) { lines.push(`\n⚠ Skipped/failed: ${failed.map((f) => "`" + f + "`").join(", ")}`); }
const summary = lines.join("\n") + "\n";

console.log("\n" + summary);
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);

// signal whether anything changed (for the workflow to decide to commit)
signal(published.length, unpublished.length);

process.exit(0);
