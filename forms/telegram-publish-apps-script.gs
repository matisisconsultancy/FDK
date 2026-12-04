/**
 * FDK EmpowerNet — Telegram → publish backend (Google Apps Script)
 * ----------------------------------------------------------------
 * Publish a note on the site from TELEGRAM, hands-free and ALWAYS ON.
 * Francesco writes to a bot; within ~1 min the bot replies IN THE SAME CHAT
 * with the live link, ready to forward.
 *
 *   FDK (Telegram) ──▶ Telegram  ◀── this script asks "any new messages?"
 *                          │            every minute (time-driven trigger)
 *                          ▼
 *                   commits a draft to GitHub (drafts/)
 *                          ▼
 *          GitHub Action → AI formats → publishes → live link
 *                          │
 *                          ▼  the bot replies in the chat with the link
 *
 * WHY POLLING (getUpdates) INSTEAD OF A WEBHOOK:
 * A published Apps Script web app always answers an incoming request with an
 * HTTP 302 redirect, never a plain 200. Telegram treats that 302 as a FAILED
 * delivery ("Wrong response from the webhook: 302 Found"), so with a webhook it
 * re-sends the same message (loops) and stops delivering the next ones (the
 * queue stalls). Polling flips it around: OUR script calls Telegram, so there
 * is no 302 to fail on. A time-driven trigger runs on Google's servers forever
 * — nothing to re-join, nothing that expires. Rock solid.
 *
 * WAYS TO SUBMIT AN ARTICLE (all supported):
 *   1. Plain text: first line = title, the rest = the article.
 *   2. A document: attach .docx (Word), .pdf or .txt — the caption is the title
 *      (or, with no caption, the first line of the document).
 * Guard = the sender's Telegram id must be on ALLOWED_IDS.
 *
 * SETUP — full walkthrough in ../TELEGRAM-SETUP.md. In short:
 *   1. Talk to @BotFather → /newbot → copy the bot TOKEN.
 *   2. New Apps Script project, paste this file.
 *   3. Services (+) → add "Drive API" → version 2   (needed for Word/PDF).
 *   4. ⚙ Project settings → Script properties → add:
 *        GITHUB_TOKEN   = <your GitHub fine-grained token>
 *        TELEGRAM_TOKEN = <the bot token from BotFather>
 *   5. Send /id to the bot, add your numeric id(s) to ALLOWED_IDS below, save.
 *   6. Run setupPolling() ONCE from the editor (authorise when asked).
 *      → it removes any webhook and schedules the minute-by-minute poll forever.
 *
 * NOTE: because the poll runs from a time-driven trigger (not a web-app
 * deployment), editing the code + SAVING is enough — no re-deploy needed.
 */

// ======================== CONFIG ========================
var CONFIG = {
  // ---- GitHub ----
  // Store the tokens in Script Properties (⚙ Project settings). Leave "" here.
  GITHUB_TOKEN: "",
  GITHUB_REPO: "matisisconsultancy/FDK",
  GITHUB_BRANCH: "claude/eager-carson-vjorjg", // branch GitHub Pages serves
  SITE_BASE: "https://fdkempowernet.com",

  // ---- Telegram ----
  TELEGRAM_TOKEN: "", // leave "" → read from Script Properties (TELEGRAM_TOKEN)
  // Telegram numeric user ids allowed to publish. Empty = anyone (NOT advised).
  // Get an id by sending /id to the bot. Example: [123456789, 987654321]
  ALLOWED_IDS: [6707632529, 1503851907, 153052893, 7105499463],

  // ---- Publishing ----
  BRAND_NAME: "FDK EmpowerNet",
  TIMEZONE: "Europe/Madrid",

  // Idioma de los mensajes de estado que ve quien publica: "it" o "en".
  LANG: "it",

  // ---- Buffer anti-fragmentación ----
  // Telegram corta a ~4096 caratteri: un newsletter lungo arriva in 2–4
  // messaggi. Invece di pubblicare ogni pezzo come nota separata, il bot
  // accumula i messaggi di fila dello stesso utente e pubblica UNA nota quando
  // passano BUFFER_SECONDS di silenzio (o quando l'autore scrive "FINE").
  BUFFER_SECONDS: 90,

  // ---- Ediciones por hora ----
  // El bot elige la edición según la hora de publicación (zona TIMEZONE):
  // `from` = hora (0–23) a partir de la cual aplica. `slot` = etiqueta del
  // sitio (debe existir en scripts/publish-note.mjs). `label` = nombre que se
  // muestra en el mensaje para compartir.
  // `label` = slot para que coincida EXACTAMENTE con la etiqueta del sitio.
  // Solo se usa si la nota NO trae la testata con la etiqueta (ver
  // "Istruzioni per le note": riga 1 = "The Velocity Edge — <Etichetta> | data | FDK").
  EDITIONS: [
    { from: 0,  slot: "Morning Brief", label: "Morning Brief" }, // 00:00–11:59
    { from: 12, slot: "Midday Pulse", label: "Midday Pulse" }, // 12:00–17:59
    { from: 18, slot: "The Close",    label: "The Close"    }, // 18:00–23:59
  ],

  // ---- Mensaje para compartir (bilingüe EN–IT) ----
  // Refleja el sello del artículo en el sitio ("The Velocity Edge · {edición}")
  // para que TODO concuerde. Usa {edition}, {title} y {url}.
  SHARE_TEMPLATE:
    "📖 The Velocity Edge · {edition}\n\n«{title}»\n\nRead it · Leggilo 👉 {url}",
};

// ===== Mensajes de estado para quien publica (idioma en CONFIG.LANG) =====
var TXT = {
  received:   { it: function (ed, t) { return "✅ <b>Ricevuto</b> · " + ed + ": «" + t + "»\nStiamo pubblicando — ti avviso qui appena è online (~1–2 min)."; },
                en: function (ed, t) { return "✅ <b>Received</b> · " + ed + ": «" + t + "»\nPublishing — I'll notify you here as soon as it's online (~1–2 min)."; } },
  noLabel:    { it: function (ed) { return "ℹ️ Nessuna etichetta nella prima riga: ho scelto " + ed + " in base all'ora. Usa la testata «The Velocity Edge — &lt;Etichetta&gt; | data | FDK»."; },
                en: function (ed) { return "ℹ️ No label on the first line: I chose " + ed + " by the time. Use the masthead «The Velocity Edge — &lt;Label&gt; | date | FDK»."; } },
  rejected:   { it: function (t, why) { return "⛔ <b>Non pubblicata:</b> «" + t + "»" + (why ? "\nMotivo: " + why : "") + "\nCorreggi e rimandala."; },
                en: function (t, why) { return "⛔ <b>Not published:</b> «" + t + "»" + (why ? "\nReason: " + why : "") + "\nFix it and send it again."; } },
  seeStatus:  { it: "🔗 Stato", en: "🔗 Status" },
  online:     { it: function (t) { return "🟢 <b>È online:</b> «" + t + "»\n👇 Copia o inoltra questo messaggio per condividerlo:"; },
                en: function (t) { return "🟢 <b>It's live:</b> «" + t + "»\n👇 Copy or forward this message to share it:"; } },
  delReq:     { it: function (s) { return "🗑️ <b>Eliminazione richiesta:</b> «" + s + "»\nTi confermo qui appena non sarà più online (~1–2 min)."; },
                en: function (s) { return "🗑️ <b>Deletion requested:</b> «" + s + "»\nI'll confirm here as soon as it's offline (~1–2 min)."; } },
  deleted:    { it: function (s) { return "🗑️ <b>Eliminato:</b> «" + s + "» non è più online."; },
                en: function (s) { return "🗑️ <b>Deleted:</b> «" + s + "» is no longer online."; } },
  slow:       { it: function (k, s, u) { return "ℹ️ La " + (k === "publish" ? "pubblicazione" : "eliminazione") + " di «" + s + "» sta impiegando più del solito. Ricontrolla tra poco:\n" + u; },
                en: function (k, s, u) { return "ℹ️ The " + (k === "publish" ? "publishing" : "deletion") + " of «" + s + "» is taking longer than usual. Check again shortly:\n" + u; } },
  delUsage:   { it: "ℹ️ Per eliminare una nota scrivi:\n<code>elimina nota: &lt;url o slug&gt;</code>\nEsempio: <code>elimina nota: the-underwriting-test</code>\noppure incolla il link completo della nota.",
                en: "ℹ️ To delete a note, send:\n<code>delete note: &lt;url or slug&gt;</code>\nExample: <code>delete note: the-underwriting-test</code>\nor paste the note's full link." },
  delErr:     { it: function (e) { return "✖ Impossibile richiedere l'eliminazione: " + e; },
                en: function (e) { return "✖ Could not request the deletion: " + e; } },
  notAllowed: { it: "⛔ Questo utente non è autorizzato a pubblicare.\nInvia /id e passa quel numero all'amministratore del bot.",
                en: "⛔ This user is not authorized to publish.\nSend /id and give that number to the bot admin." },
  idMsg:      { it: function (id) { return "🆔 Il tuo id Telegram è: <code>" + id + "</code>\n\nPassalo a chi amministra il bot per autorizzarti."; },
                en: function (id) { return "🆔 Your Telegram id is: <code>" + id + "</code>\n\nGive it to the bot admin to authorize you."; } },
  noText:     { it: "⚠️ Non ho trovato testo da pubblicare.\n\n", en: "⚠️ I couldn't find any text to publish.\n\n" },
  noTitle:    { it: "⚠️ Non sono riuscito a leggere un titolo pulito. Invia il titolo su una riga a parte (senza la data).",
                en: "⚠️ I couldn't read a clean title. Send the title on its own line (without the date)." },
  badSlug:    { it: "⚠️ Il titolo non genera un URL valido. Usa del testo con lettere.",
                en: "⚠️ The title doesn't make a valid URL. Use text with letters." },
  pubErr:     { it: function (e) { return "✖ Impossibile pubblicare: " + e; }, en: function (e) { return "✖ Could not publish: " + e; } },
  delConfirm: { it: function (s) { return "🗑️ Vuoi eliminare «" + s + "»?\nRispondi <b>SÌ</b> per confermare, oppure <b>NO</b> per annullare."; },
                en: function (s) { return "🗑️ Delete «" + s + "»?\nReply <b>YES</b> to confirm, or <b>NO</b> to cancel."; } },
  delWhich:   { it: "🗑️ Quale nota vuoi eliminare? Incolla il link della nota, oppure scrivi:\n<code>elimina nota: &lt;url o slug&gt;</code>",
                en: "🗑️ Which note do you want to delete? Paste the note's link, or send:\n<code>delete note: &lt;url or slug&gt;</code>" },
  delCancelled: { it: "✖ Eliminazione annullata.", en: "✖ Deletion cancelled." },
  delNotFound: { it: function (s) { return "⚠️ Non trovo «" + s + "» online. Controlla il link o lo slug (o la nota è già stata eliminata)."; },
                 en: function (s) { return "⚠️ I can't find «" + s + "» online. Check the link or slug (or the note is already deleted)."; } },
  collecting: { it: "📝 <b>Ricevuto.</b> Se il testo è spezzato in più messaggi, mandali pure: li unisco in <b>una</b> sola nota.\nScrivi <b>FINE</b> per pubblicare subito.",
                en: "📝 <b>Got it.</b> If the text is split across messages, keep sending: I'll merge them into <b>one</b> note.\nType <b>FINE</b> to publish now." },
  flushEmpty: { it: "ℹ️ Non c'è nulla in attesa da pubblicare.", en: "ℹ️ There's nothing waiting to publish." },
  tooShort:   { it: "ℹ️ Questo sembra un messaggio, non una nota (troppo corto): non l'ho pubblicato. Inviami il testo completo dell'edizione.",
                en: "ℹ️ This looks like a message, not a note (too short): I didn't publish it. Send the full edition text." },
  bufLost:    { it: function (e) { return "✖ Non sono riuscito a pubblicare la nota in sospeso: " + e + "\nRimanda il testo."; },
                en: function (e) { return "✖ I couldn't publish the pending note: " + e + "\nPlease resend the text."; } },
};
function L(key) { var m = TXT[key]; return m ? (m[CONFIG.LANG] || m.it) : ""; }
// ========================================================

/* ==================== ONE-TIME SETUP ==================== */

/**
 * Run this ONCE from the editor. It:
 *   1. Removes any Telegram webhook (webhook + polling are mutually exclusive).
 *   2. Schedules pollUpdates() to run every minute, forever.
 * Re-running it is safe (it de-duplicates the trigger).
 */
function setupPolling() {
  var del = tgApi_("deleteWebhook", { drop_pending_updates: false });
  Logger.log("deleteWebhook → " + del);
  installTrigger();
  Logger.log("✅ Polling activo: pollUpdates cada 1 minuto (siempre activo).");
}

function installTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === "pollUpdates") ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger("pollUpdates").timeBased().everyMinutes(1).create();
  Logger.log("⏱️ Disparador instalado: pollUpdates cada 1 minuto.");
}

/** Optional: stop the automation. */
function removeTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === "pollUpdates") ScriptApp.deleteTrigger(t);
  });
  Logger.log("🛑 Disparador eliminado.");
}

/* ==================== MAIN POLL LOOP ==================== */

// Time-driven entry point. Asks Telegram for new messages and publishes them.
function pollUpdates() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(2000)) return; // never let two runs overlap
  try {
    // Runs every minute: notify when a pending publish is actually live, or a
    // pending deletion is actually gone. Must be BEFORE the early return below.
    processPendingConfirms_();

    // Also every minute: publish any buffered text that has gone quiet for
    // BUFFER_SECONDS (the anti-fragmentation debounce). BEFORE the early return
    // so a buffer still flushes on a minute with no new messages.
    flushQuietBuffers_();

    var props = PropertiesService.getScriptProperties();
    var offset = Number(props.getProperty("TG_OFFSET") || 0);

    var raw = tgApi_("getUpdates", { offset: offset, timeout: 0, allowed_updates: ["message"] });
    var resp = JSON.parse(raw);
    if (!resp.ok || !resp.result || !resp.result.length) return;

    // Telegram caps a message at 4096 chars and auto-splits a longer paste into
    // several messages. getUpdates drains all pending updates at once, so the
    // split parts always arrive together — stitch them back into one article.
    var items = groupUpdates_(resp.result);

    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (it.msg) {
        if (it.texts && it.texts.length > 1) it.msg.text = it.texts.join(""); // rebuild split text
        try {
          processMessage_(it.msg);
        } catch (e) {
          Logger.log("✖ update " + it.update_id + ": " + e);
          try { tgSend_(it.msg.chat && it.msg.chat.id, L("pubErr")(String(e))); } catch (e2) {}
        }
      }
      // Confirm through the LAST update in the group so retries never re-process.
      props.setProperty("TG_OFFSET", String(it.update_id + 1));
    }
  } finally {
    lock.releaseLock();
  }
}

// Merge consecutive text messages that are pieces of ONE long paste that
// Telegram split at its 4096-char limit. Telegram breaks at the nearest space/
// newline, so a piece can land below 4096 — length alone is unreliable. The
// dependable signal is TIME: split (or hand-continued) pieces arrive from the
// same user within a few seconds, while two distinct articles are always far
// apart. So we merge same-user text that arrives within WINDOW seconds of a
// prior SUBSTANTIAL piece (MIN_PREV guards against fusing two short notes).
function groupUpdates_(updates) {
  var items = [];
  var WINDOW = 20;      // seconds allowed between pieces of the same article
  var MIN_PREV = 1000;  // the running piece must be this big to accept a continuation
  for (var i = 0; i < updates.length; i++) {
    var u = updates[i];
    var msg = u.message || u.edited_message;
    if (!msg) { items.push({ update_id: u.update_id, msg: null }); continue; }

    var text = (typeof msg.text === "string") ? msg.text : null;
    var isCmd = text != null && /^\//.test(text.trim());
    var prev = items.length ? items[items.length - 1] : null;

    var canMerge = text != null && !isCmd && prev && prev.mergeable &&
      prev.chatId === (msg.chat && msg.chat.id) &&
      prev.fromId === (msg.from && msg.from.id) &&
      prev.len >= MIN_PREV &&
      (msg.date - prev.lastDate) <= WINDOW;

    if (canMerge) {
      prev.texts.push(text);
      prev.len += text.length;
      prev.lastDate = msg.date;
      prev.update_id = u.update_id; // still mergeable, so 3+ pieces also join
    } else {
      items.push({
        update_id: u.update_id,
        msg: msg,
        chatId: msg.chat && msg.chat.id,
        fromId: msg.from && msg.from.id,
        texts: text != null ? [text] : null,
        len: text != null ? text.length : 0,
        lastDate: msg.date,
        mergeable: text != null && !isCmd,
      });
    }
  }
  return items;
}

/* ============ PENDING CONFIRMATIONS (publish live / delete gone) ============ */

// Queue an item to confirm on a later poll once its URL state actually changes.
function addPendingConfirm_(entry) {
  var props = PropertiesService.getScriptProperties();
  var list = [];
  try { var raw = props.getProperty("PENDING_CONFIRMS"); if (raw) list = JSON.parse(raw); } catch (e) {}
  entry.since = Date.now();
  list.push(entry);
  props.setProperty("PENDING_CONFIRMS", JSON.stringify(list));
}

// Each poll: for each pending item, check the real URL and notify when ready.
function processPendingConfirms_() {
  var props = PropertiesService.getScriptProperties();
  var raw = props.getProperty("PENDING_CONFIRMS");
  if (!raw) return;
  var list;
  try { list = JSON.parse(raw); } catch (e) { props.deleteProperty("PENDING_CONFIRMS"); return; }
  if (!list || !list.length) return;

  var now = Date.now();
  var keep = [];
  for (var i = 0; i < list.length; i++) {
    var e = list[i];
    var live = urlIsLive_(e.url);
    if (e.type === "publish" && live) {
      // Now visible → send the clean, shareable message (link is safe to forward).
      tgSend_(e.chatId, L("online")(escapeHtml_(e.title || e.slug)));
      tgSend_(e.chatId, buildShare_(e.title || e.slug, e.url, e.edition || ""));
      continue;
    }
    // Set aside by the site (title not valid, same text already online…):
    // say so at once, with the reason, instead of waiting in silence.
    if (e.type === "publish" && !live && e.draft) {
      var why = rejectedReason_(e.draft);
      if (why !== null) { tgSend_(e.chatId, L("rejected")(escapeHtml_(e.title || e.slug), escapeHtml_(why))); continue; }
    }
    // The site can publish a note under a slightly different slug than the one
    // the bot announced: a recurring title gets a date appended, and the
    // formatter/repair can extend the slug. The exact URL then 404s forever and
    // the author only ever sees the 25-min timeout. After a short grace, look
    // the note up in the live posts.js (newest first) by its announced slug as
    // a prefix, and confirm with the slug that is actually online.
    if (e.type === "publish" && !live && e.slug && (now - (e.since || now)) > 2 * 60 * 1000) {
      var realSlug = findLiveSlug_(e.slug);
      if (realSlug && realSlug !== e.slug) {
        var realUrl = CONFIG.SITE_BASE + "/" + realSlug + "/";
        if (urlIsLive_(realUrl)) {
          tgSend_(e.chatId, L("online")(escapeHtml_(e.title || realSlug)));
          tgSend_(e.chatId, buildShare_(e.title || realSlug, realUrl, e.edition || ""));
          continue;
        }
      }
    }
    if (e.type === "delete" && !live) {
      tgSend_(e.chatId, L("deleted")(escapeHtml_(e.slug)));
      continue;
    }
    // Not ready yet — give up after 25 min so nothing lingers forever.
    if (now - (e.since || now) > 25 * 60 * 1000) {
      tgSend_(e.chatId, L("slow")(e.type, escapeHtml_(e.slug), e.url));
      continue;
    }
    keep.push(e);
  }
  if (keep.length) props.setProperty("PENDING_CONFIRMS", JSON.stringify(keep));
  else props.deleteProperty("PENDING_CONFIRMS");
}

// Commit an unpublish marker and start watching for the note to go offline.
// Shared by the explicit command and the confirmed loose-intent path.
function doUnpublish_(chatId, slug) {
  try {
    var durl = CONFIG.SITE_BASE + "/" + slug + "/";
    // Verify the note is actually online first. Without this, deleting a slug
    // that never existed (a typo, or a title that produced a different slug)
    // would leave its URL 404 from the start — and the confirmation loop, which
    // fires "deleted" the moment the URL is not 200, would send a FALSE
    // "Eliminato" while the real note stayed online.
    if (!urlIsLive_(durl)) { tgSend_(chatId, L("delNotFound")(escapeHtml_(slug))); return; }
    commitFile_("drafts/unpublish/" + slug + ".txt", slug + "\n", "Unpublish via Telegram: " + slug);
    tgSend_(chatId, L("delReq")(escapeHtml_(slug)));
    addPendingConfirm_({ type: "delete", slug: slug, chatId: chatId, url: durl });
  } catch (err) {
    tgSend_(chatId, L("delErr")(String(err)));
  }
}

// A short-lived "delete X?" question, per chat, awaiting a SÍ/NO answer.
function pendingDeleteKey_(chatId) { return "PENDING_DELETE_" + chatId; }
function setPendingDelete_(chatId, slug) {
  PropertiesService.getScriptProperties()
    .setProperty(pendingDeleteKey_(chatId), JSON.stringify({ slug: slug, since: Date.now() }));
}
function getPendingDelete_(chatId) {
  var raw = PropertiesService.getScriptProperties().getProperty(pendingDeleteKey_(chatId));
  if (!raw) return null;
  try {
    var p = JSON.parse(raw);
    if (Date.now() - (p.since || 0) > 10 * 60 * 1000) { clearPendingDelete_(chatId); return null; } // expire after 10 min
    return p;
  } catch (e) { clearPendingDelete_(chatId); return null; }
}
function clearPendingDelete_(chatId) {
  PropertiesService.getScriptProperties().deleteProperty(pendingDeleteKey_(chatId));
}

// True when the URL responds 200 (the page is actually served).
function urlIsLive_(url) {
  try {
    var res = UrlFetchApp.fetch(url, { method: "get", muteHttpExceptions: true, followRedirects: true });
    return res.getResponseCode() === 200;
  } catch (e) { return false; }
}

// Find the slug a note was actually published under, when it differs from the
// one the bot announced (date appended to a recurring title, or a slug the
// formatter/repair extended). posts.js is newest-first, so the first entry
// whose slug equals baseSlug or starts with "baseSlug-" is the fresh note.
function findLiveSlug_(baseSlug) {
  try {
    var res = UrlFetchApp.fetch(CONFIG.SITE_BASE + "/posts.js", { method: "get", muteHttpExceptions: true });
    if (res.getResponseCode() !== 200) return null;
    var txt = res.getContentText();
    var re = /url:\s*"\/([^"]+)"/g, m;
    while ((m = re.exec(txt)) !== null) {
      var s = m[1].replace(/\/+$/, "");
      if (s === baseSlug || s.indexOf(baseSlug + "-") === 0) return s;
    }
    return null;
  } catch (e) { return null; }
}

// Handle one Telegram message: commands, allow-list, then publish + reply.
function processMessage_(msg) {
  var chatId = msg.chat && msg.chat.id;
  var fromId = msg.from && msg.from.id;
  var text = String(msg.text || "").trim();

  // ---- helper commands (never publish) ----
  if (text === "/id" || text === "/id@") {
    tgSend_(chatId, L("idMsg")(fromId));
    return;
  }
  if (/^\/(start|help|ayuda)\b/i.test(text)) { tgSend_(chatId, helpText_()); return; }

  // ---- allow-list ----
  if (CONFIG.ALLOWED_IDS.length && CONFIG.ALLOWED_IDS.indexOf(fromId) === -1) {
    tgSend_(chatId, L("notAllowed"));
    return;
  }

  // ---- delete flow ------------------------------------------------------
  // The bot must NEVER publish a delete request as a new note. Three layers:
  //   1. a pending confirmation (the user answered SÍ/NO to "delete X?");
  //   2. an explicit command "borrar nota: <url|slug>" → delete immediately;
  //   3. a *loose* delete intent — one of our own links pasted, or a short
  //      message with a delete verb ("bórrala", "elimina la de prueba",
  //      "borrado", …). These are confirmed (or we ask which note), and are
  //      intercepted BEFORE the publish path so they can't become junk notes.

  // 1) answer to a pending "delete X?" question -------------------------------
  var pend = getPendingDelete_(chatId);
  if (pend) {
    if (/^\s*(?:s[íìi]|yes|ok(?:ay)?|va bene|conferm[oa]|d(?:'|’)accordo|dai|certo|s[íì]\s*b[óo]rra|b[óo]rrala|elimina(?:la)?|adelante)\b/i.test(text)) {
      clearPendingDelete_(chatId);
      doUnpublish_(chatId, pend.slug);
      return;
    }
    if (/^\s*(?:no|annulla|cancell?a|cancel(?:ar)?|stop|ferma|lascia)\b/i.test(text)) {
      clearPendingDelete_(chatId);
      tgSend_(chatId, L("delCancelled"));
      return;
    }
    // Any other message abandons the pending delete and is handled normally.
    clearPendingDelete_(chatId);
  }

  // 2) explicit command → delete immediately (trusted, one step) ---------------
  // Natural verbs in Italian/English (Spanish tolerated silently as a fallback):
  //   delete / remove / elimina(re) / cancella(re)  [+ borrar/eliminar]
  // The ":" and the word "nota"/"note" are all optional — any of these work:
  //   "elimina nota: <x>"  "elimina nota <x>"  "elimina: <x>"  "elimina <x>"
  //   "delete note <x>"  "/delete <x>"  "cancella <x>"  "remove <x>"
  var V = "delete|remove|elimina(?:re)?|cancella(?:re)?|borrar|eliminar";
  var del = text.match(new RegExp(
    "^\\s*\\/?(?:" + V + ")\\b(?:\\s+(?:la\\s+)?(?:nota|note))?\\s*[:：]?\\s*([\\s\\S]*)$", "i"));
  if (del) {
    var arg = del[1].trim();
    var slugCmd = slugFromArg_(arg);
    // Delete immediately only when the argument is a SINGLE token (a slug or a
    // URL). A multi-word argument ("la nota di prova", or an article that just
    // happens to start with "delete") is ambiguous → fall through to the loose
    // handler, which confirms or asks which note, and never publishes it.
    if (slugCmd && /^\S+$/.test(arg)) { doUnpublish_(chatId, slugCmd); return; }
    if (!arg) { tgSend_(chatId, L("delUsage")); return; }
    // else: fall through to loose intent handling below.
  }

  // 3) loose delete intent (plain text only; documents are always articles) ----
  if (msg.text && !msg.document) {
    var host = String(CONFIG.SITE_BASE || "").replace(/^https?:\/\//i, "").replace(/\/+$/, "");
    var siteRe = new RegExp(host.replace(/[.]/g, "\\.") + "\\/([a-z0-9][a-z0-9-]*)", "i");
    var mUrl = host ? text.match(siteRe) : null;
    var deleteVerb = /\b(?:borra(?:r|do|la)?|b[óo]rrala|elimina(?:r|la|re)?|cancell?a(?:re)?|delete|remove|unpublish|quita(?:r|la)?)\b/i.test(text);
    var words = text.trim().split(/\s+/).filter(Boolean).length;
    var isShort = words <= 15 && (text.match(/\n/g) || []).length <= 1;

    // A) one of our own note links pasted → confirm deleting that slug.
    if (mUrl && mUrl[1]) {
      setPendingDelete_(chatId, mUrl[1].toLowerCase());
      tgSend_(chatId, L("delConfirm")(escapeHtml_(mUrl[1].toLowerCase())));
      return;
    }
    // B) short message with a delete verb but no link.
    if (deleteVerb && isShort) {
      // Try "borrar <slug>" style where the slug is a single hyphenated token.
      var mSlug = text.match(/\b([a-z0-9]+(?:-[a-z0-9]+){1,})\b/i);
      if (mSlug) {
        setPendingDelete_(chatId, mSlug[1].toLowerCase());
        tgSend_(chatId, L("delConfirm")(escapeHtml_(mSlug[1].toLowerCase())));
      } else {
        tgSend_(chatId, L("delWhich"));   // delete intent, but we don't know which note
      }
      return;
    }
  }

  // ---- publish-now command: flush the buffer immediately ----
  if (/^\s*\/?(?:fine|pubblica|publica|publish|invia)\s*[.!]?$/i.test(text)) {
    flushBuffer_(chatId);
    return;
  }

  // ---- a document (.docx/.pdf/.txt) is a complete article → publish now ----
  if (msg.document) { publishArticle_(msg); return; }

  // ---- plain text → buffer it (anti-fragmentation) ----
  // Consecutive text messages from the same author are accumulated and
  // published as ONE note after BUFFER_SECONDS of quiet (or on "FINE"), so a
  // long paste that Telegram split into several messages is never fragmented
  // into several notes.
  if (text) { appendToBuffer_(chatId, fromId, msg.text); return; }

  tgSend_(chatId, L("noText") + helpText_());
}

// Build and commit ONE note from a message: the flushed text buffer, or a
// document. (The former processMessage_ publish path, now reusable.)
function publishArticle_(msg) {
  var chatId = msg.chat && msg.chat.id;
  var got = extractContent_(msg);       // { text, title, source }
  var raw = (got.text || "").trim();
  if (!raw) { tgSend_(chatId, L("noText") + helpText_()); return; }

  // A real edition runs hundreds of words. A short line ("È pubblicato o no?",
  // "grazie", a stray reply) is a message, not a note — never publish it, or it
  // becomes a junk draft the site then rejects. Documents are exempt (a short
  // caption can accompany a long file).
  if (!msg.document && (raw.match(/[A-Za-zÀ-ÿ0-9’'-]+/g) || []).length < 40) {
    tgSend_(chatId, L("tooShort"));
    return;
  }

  // A masthead line ("The Velocity Edge — In Focus | August 4, 2026 | FDK")
  // NEVER becomes the title: we only lift the DATE and the EDITION from it.
  // The real (chapter) title is the next line.
  var parsed = parseHeader_(raw);

  var title, article;
  // A document caption is the title only when it reads like one: a caption
  // that is a masthead / label ("In Focus", "GVI") gives the edition, and one
  // that cleans to under three words ("FDK’s Take" → "Take") is ignored — the
  // title is then read from the document, as for plain text.
  var cap = String(got.title || "").trim();
  if (cap && !parsed.edition) {
    var capMast = detectMasthead_(cap);
    if (capMast && /^(Morning Brief|Midday Pulse|The Close|The Week Ahead|In Focus|GVI)$/.test(capMast.edition || "")) { parsed.edition = capMast.edition; if (!parsed.dateObj) parsed.dateObj = capMast.dateObj; }
  }
  if (cap && (detectMasthead_(cap) || cleanTitle_(cap).split(/\s+/).filter(Boolean).length < 3)) cap = "";
  if (cap) {
    title = cap;
    article = parsed.hadMasthead ? parsed.body : raw;
  } else {
    title = parsed.title;
    article = parsed.body;
  }
  var rawTitle = String(title || "").trim().slice(0, 200);
  // A date written in the title becomes the note's DATE — never part of the title.
  var titleDate = parsed.dateObj ? null : dateFromText_(rawTitle);
  title = cleanTitle_(rawTitle); // strip date / FDK / brand / dashes → Title Case
  if (!title) {
    // The first candidate was pure date/masthead cruft (e.g. a date on its own
    // line above the real headline). Fall back to the first *title-like* body
    // line — short, not a full sentence — and lift its date if it carries one.
    var bl = String(article || "").split(/\r?\n/);
    for (var bi = 0; bi < bl.length; bi++) {
      var cand = bl[bi].trim();
      if (!cand) continue;
      var words = cand.split(/\s+/).length;
      var titleLike = words <= 14 && !/[.!?]$/.test(cand);
      var ct = titleLike ? cleanTitle_(cand.slice(0, 200)) : "";
      if (ct) {
        title = ct;
        if (!parsed.dateObj && !titleDate) { var dd = dateFromText_(cand); if (dd) titleDate = dd; }
        article = bl.slice(bi + 1).join("\n").trim();
        break;
      }
      // Stop at the first real prose line: if it isn't title-like, there is no
      // separate headline — don't turn a paragraph into a title.
      if (!titleLike) break;
    }
  }
  if (!title) { tgSend_(chatId, L("noTitle")); return; }
  if (!article) article = title;

  var slug = kebab_(title);
  if (!slug) { tgSend_(chatId, L("badSlug")); return; }

  // ---- date + edition: masthead > date-in-title > today / by-time -----------
  var when = (parsed.dateObj || titleDate) ? dateParts_(parsed.dateObj || titleDate) : todayParts_();
  var ed = parsed.edition ? { slot: parsed.edition, label: parsed.edition } : editionFor_(new Date());

  // A recurring title ("Daily Update", "The Next Economy Research Centre"…)
  // already has a note at its address: this one gets the date in its address
  // (daily-update-2026-10-12, then -2, -3…) — the same rule the site applies —
  // so the link we announce is the new note, never the old one.
  if (urlIsLive_(CONFIG.SITE_BASE + "/" + slug + "/")) {
    var baseSlug = slug;
    slug = baseSlug + "-" + when.iso;
    for (var n = 2; n < 20 && urlIsLive_(CONFIG.SITE_BASE + "/" + slug + "/"); n++) slug = baseSlug + "-" + when.iso + "-" + n;
  }

  // ---- build + commit the draft (title/slug pinned; body AI-formatted) ----
  var draft =
    "---\n" +
    "title: " + title + "\n" +
    "slug: " + slug + "\n" +
    "date: " + when.pretty + "\n" +
    "slot: " + ed.slot + "\n" +
    "format: ai\n" +
    "---\n\n" +
    article + "\n";

  commitFile_("drafts/" + when.iso + "-" + slug + ".md", draft, "Publish via Telegram: " + title);

  var url = CONFIG.SITE_BASE + "/" + slug + "/";

  // Instant receipt only — NOT the shareable link yet: the note is not visible
  // until the build + Pages deploy finish. The shareable message is sent later,
  // once we've verified the URL is actually live (see processPendingConfirms_).
  // Receipt only — no link at all. The link arrives when the note is live.
  tgSend_(chatId, L("received")(escapeHtml_(ed.label), escapeHtml_(title)));
  if (!parsed.edition) tgSend_(chatId, L("noLabel")(escapeHtml_(ed.label)));
  // Length is not the bot's business: a note over its reading time (5 min,
  // 10 for In Focus / The Week Ahead) is condensed by scripts/format-draft.mjs.

  addPendingConfirm_({ type: "publish", slug: slug, chatId: chatId, url: url, title: title, edition: ed.label,
                       draft: when.iso + "-" + slug + ".md" });
}

/* ============ ANTI-FRAGMENTATION BUFFER ============ */
// Telegram splits a long paste into several messages, which can land in
// different one-minute polls. So we accumulate an author's consecutive text
// messages and publish ONE note once BUFFER_SECONDS pass with no new piece (or
// when the author sends "FINE"). Each piece is stored durably in its own Script
// Property (BUF_<chat>_<i>, each ≤ one Telegram message ≈ 4 KB, under the 9 KB
// property limit); ACTIVE_BUFFERS holds the small per-chat metadata.
function nowSec_() { return Math.floor(Date.now() / 1000); }
function activeBuffers_() {
  var raw = PropertiesService.getScriptProperties().getProperty("ACTIVE_BUFFERS");
  if (!raw) return {};
  try { return JSON.parse(raw) || {}; } catch (e) { return {}; }
}
function saveActiveBuffers_(obj) {
  var props = PropertiesService.getScriptProperties();
  if (obj && Object.keys(obj).length) props.setProperty("ACTIVE_BUFFERS", JSON.stringify(obj));
  else props.deleteProperty("ACTIVE_BUFFERS");
}

// Add one text piece to the author's buffer; ack only on the first piece.
function appendToBuffer_(chatId, fromId, text) {
  var piece = String(text || "");
  if (!piece.trim()) { tgSend_(chatId, L("noText") + helpText_()); return; }
  var props = PropertiesService.getScriptProperties();
  var bufs = activeBuffers_();
  var key = String(chatId);
  var b = bufs[key] || { from: fromId, n: 0, last: 0 };
  try {
    props.setProperty("BUF_" + key + "_" + b.n, piece);
  } catch (e) {
    // A property write can fail (9 KB limit on heavy multibyte text): publish
    // what we have plus this piece right away rather than lose it.
    flushBuffer_(chatId, piece);
    return;
  }
  var first = b.n === 0;
  b.n += 1;
  b.last = nowSec_();
  b.from = fromId;
  bufs[key] = b;
  saveActiveBuffers_(bufs);
  if (first) tgSend_(chatId, L("collecting"));
}

// Concatenate the buffered pieces (optionally plus a trailing piece), clear the
// buffer and publish ONE note. Triggered by "FINE", by the debounce, or by an
// overflowing append.
function flushBuffer_(chatId, extraPiece) {
  var props = PropertiesService.getScriptProperties();
  var bufs = activeBuffers_();
  var key = String(chatId);
  var b = bufs[key];
  var parts = [];
  if (b) {
    for (var i = 0; i < b.n; i++) {
      var p = props.getProperty("BUF_" + key + "_" + i);
      if (p != null) parts.push(p);
      props.deleteProperty("BUF_" + key + "_" + i);
    }
    delete bufs[key];
    saveActiveBuffers_(bufs);
  }
  if (typeof extraPiece === "string" && extraPiece) parts.push(extraPiece);
  var text = parts.join("\n\n").trim();
  if (!text) { tgSend_(chatId, L("flushEmpty")); return; }
  try {
    publishArticle_({ chat: { id: chatId }, from: { id: b ? b.from : null }, text: text });
  } catch (e) {
    tgSend_(chatId, L("bufLost")(String(e)));
  }
}

// Called every poll: flush any buffer quiet for ≥ BUFFER_SECONDS.
function flushQuietBuffers_() {
  var bufs = activeBuffers_();
  var keys = Object.keys(bufs);
  if (!keys.length) return;
  var cutoff = nowSec_() - (CONFIG.BUFFER_SECONDS || 90);
  for (var i = 0; i < keys.length; i++) {
    var k = keys[i];
    if ((bufs[k].last || 0) <= cutoff) {
      try { flushBuffer_(Number(k)); } catch (e) { Logger.log("flush " + k + ": " + e); }
    }
  }
}

// Split the incoming text into { title, body, dateObj, edition, hadMasthead }.
// If the first line is a masthead ("The Velocity Edge — In Focus | August 4,
// 2026 | FDK") it is removed from the title and only used to lift the date and
// the edition; the real title is the next non-empty line.
function parseHeader_(text) {
  var lines = String(text || "").split(/\r?\n/);
  var i = 0;
  while (i < lines.length && !lines[i].trim()) i++;   // first non-empty line
  var first = (lines[i] || "").trim();

  var mast = detectMasthead_(first);
  var t = titleAt_(lines, mast ? i + 1 : i);
  if (mast) {
    var body = t.title ? lines.slice(t.next).join("\n").trim() : lines.slice(i + 1).join("\n").trim();
    return { title: t.title, body: body, dateObj: mast.dateObj, edition: mast.edition, hadMasthead: true };
  }
  return {
    title: t.title,
    body: lines.slice(t.next).join("\n").trim(),
    dateObj: null, edition: null, hadMasthead: false,
  };
}

// The title from line `j` on, as a reader sees it on the page:
//  · a topic strip above it ("Global Markets · AI Supercycle · Energy · Europe")
//    or a lone label ("IN FOCUS", "INTELLIGENCE |") is skipped, not taken as title;
//  · a headline set in capitals and wrapped over two lines ("THE AGE OF
//    PERVASIVE" / "INTELLIGENCE") is joined back into one.
// Returns { title, next } — `next` is the first line of the body.
function titleAt_(lines, j) {
  var nonEmpty = function (k) { while (k < lines.length && !lines[k].trim()) k++; return k; };
  j = nonEmpty(j);
  for (var guard = 0; guard < 3 && j < lines.length; guard++) {
    var l = lines[j].trim();
    var strip = (l.match(/[·•|]/g) || []).length >= 2;
    var label = /^(the\s+)?(morning\s+(brief|view)|midday(\s+pulse)?|the\s+close|(the\s+)?week\s+ahead|in\s+focus|gvi)\s*([|—–:\-].*)?$/i.test(l) && l === l.toUpperCase();
    var nextIdx = nonEmpty(j + 1);
    if (!(strip || label) || nextIdx >= lines.length) break;
    j = nextIdx;
  }
  var title = (lines[j] || "").trim();
  var next = j + 1;
  var caps = function (x) { var letters = x.replace(/[^A-Za-z]/g, ""); return letters.length > 0 && letters === letters.toUpperCase(); };
  var k = nonEmpty(j + 1);
  if (title && k < lines.length) {
    var cont = lines[k].trim();
    if (caps(title) && caps(cont) && cont.split(/\s+/).length <= 3 && !/[.!?:;]$/.test(cont) &&
        (title + " " + cont).split(/\s+/).length <= 12 && !/[·•|]/.test(cont)) {
      title = title + " " + cont;
      next = k + 1;
    }
  }
  return { title: title, next: next };
}

// Detect a masthead line and pull its date + edition. Handles both "|" and
// em/en-dash separators, e.g. "The Velocity Edge — Closing of the Day |
// August 12, 2026 | FDK". Returns null if the line is just a normal title.
function detectMasthead_(line) {
  if (!line) return null;
  // Dates in BOTH orders: "August 4, 2026" and "22 September 2026".
  var DATE = "(?:[A-Z][a-z]+\\s+\\d{1,2},?\\s*\\d{4}|\\d{1,2}\\s+[A-Z][a-z]+\\s+\\d{4})";
  var hasDate = new RegExp(DATE).test(line);
  // The line minus any date/FDK/brand/separators (incl. ":") — is what's left
  // JUST an edition name? (so a bare "Closing of the Day" or "22 September
  // 2026: Provisional Nowcast" is read as the edition, not the title).
  var bare = line.replace(new RegExp(DATE, "g"), "").replace(/\bfdk\b/gi, "")
                 .replace(/the\s+velocity\s+edge/gi, "").replace(/[|—–:]/g, " ")
                 .replace(/\s{2,}/g, " ").trim();
  var editionOnly = /^(the\s+)?(closing(\s+of\s+the\s+day)?|the\s+close|morning\s+(view|note|brief)|midday(\s+pulse)?|in\s+focus|night\s+briefing|evening(\s+note)?|market\s+watch|breaking\s+news|(daily\s+|provisional\s+)?nowcast|executive\s+synthesis|sunday\s+edition|today'?s?\s+edition|(the\s+)?week\s+ahead|gvi)$/i.test(bare);
  var looks = /the velocity edge/i.test(line) || /\bFDK\b/i.test(line) ||
              (/[|—–:]/.test(line) && hasDate) || editionOnly || (hasDate && bare === "");
  if (!looks) return null;

  var dateObj = null;
  var dm = line.match(new RegExp(DATE));
  if (dm) { var d = new Date(dm[0]); if (!isNaN(d.getTime())) dateObj = d; }

  // Split on | — – : ; the edition is the first segment that is one of the six labels.
  var segs = line.split(/\s*[|—–:]\s*/);
  for (var k = 0; k < segs.length; k++) { var ne = normalizeEdition_(segs[k]); if (ne) return { dateObj: dateObj, edition: ne }; }
  return { dateObj: dateObj, edition: null };
}

// Map whatever edition wording the note uses to a canonical site slot, so the
// note is classified and time-stamped correctly (Morning View / Midday Pulse /
// The Close…). Unknown editions are kept (tidied) as-is.
// The six labels of "Istruzioni per le note": Morning Brief, Midday Pulse,
// The Close, The Week Ahead, In Focus, GVI.
function normalizeEdition_(ed) {
  var e = String(ed || "").toLowerCase();
  if (/\bgvi\b|global velocity index|nowcast|espresso index|corporate benchmark|country rankings/.test(e)) return "GVI";
  if (/week\s*ahead/.test(e)) return "The Week Ahead";
  if (/in\s*focus/.test(e)) return "In Focus";
  if (/clos/.test(e)) return "The Close";              // The Close / Closing of the Day
  if (/morning/.test(e)) return "Morning Brief";       // Morning Brief / Morning View
  if (/midday|mid-day/.test(e)) return "Midday Pulse";
  if (/night|evening|midnight/.test(e)) return "The Close";
  return null;   // not one of the six labels → chosen by the time, and the bot says so
}

// Pull a "Month D, YYYY" date out of free text (title or masthead), if present.
function dateFromText_(t) {
  t = String(t || "");
  var m = t.match(/([A-Z][a-z]+\s+\d{1,2},?\s*\d{4})/) || // "August 4, 2026"
          t.match(/(\d{1,2}\s+[A-Z][a-z]+\s+\d{4})/);      // "22 September 2026"
  if (m) { var d = new Date(m[1]); if (!isNaN(d.getTime())) return d; }
  return null;
}

// Clean a title into a publishable one: remove any date, weekday prefix, "FDK"
// and the brand, turn masthead separators (| — –) into a colon, and apply Title
// Case. Dates and cruft never belong in the title — the date goes to the note.
function cleanTitle_(t) {
  t = String(t || "");
  t = t.replace(/^\s*(mon|tues|wednes|thurs|fri|satur|sun)day\b\s*,?\s*/i, ""); // weekday prefix
  t = t.replace(/[A-Za-z]+\s+\d{1,2},?\s*\d{4}/g, "");     // dates "Month D, YYYY"
  t = t.replace(/\d{1,2}\s+[A-Za-z]+\s+\d{4}/g, "");       // dates "DD Month YYYY"
  t = t.replace(/\bfdk(['’]s)?\b/gi, "");
  t = t.replace(/the\s+velocity\s+edge(['’]s)?/gi, "");
  // An edition name in front of the title belongs to line 1, not the title
  // ("Midday Pulse: Oil Slips" → "Oil Slips"); GVI stays, it names the index.
  t = t.replace(/^\s*(the\s+)?(morning\s+(brief|view|note)|midday(\s+pulse)?|the\s+close|closing\s+of\s+the\s+day|(the\s+)?week\s+ahead|in\s+focus)\s*[|—–:\-]\s*/i, "");
  t = t.replace(/^[\s'’‘`"“”«»]+/, "");                 // never start with a quote or apostrophe
  var parts = t.split(/\s*[|—–]\s*/).map(function (x) { return x.trim(); }).filter(Boolean);
  t = parts.join(": ");
  t = t.replace(/\s{2,}/g, " ").replace(/^[\s:,\-]+|[\s:,\-]+$/g, "").trim();
  return toTitleCase_(t);
}

// Normalize a title to natural Title Case, whatever case it arrives in
// (ALL CAPS, all-lowercase, or mixed). Minor words (the, of, and, to…) stay
// lowercase unless first/last. Preserves acronyms and proper nouns that carry
// internal capitals (AI, GVI, FDK, SoftBank, OpenAI…).
function toTitleCase_(s) {
  s = String(s || "").trim();
  if (!s) return s;
  var letters = s.replace(/[^A-Za-z]/g, "");
  var allCaps = letters && letters === letters.toUpperCase();
  var MINOR = { a:1,an:1,and:1,as:1,at:1,but:1,by:1,"for":1,"if":1,"in":1,nor:1,of:1,on:1,or:1,per:1,the:1,to:1,up:1,via:1,vs:1 };
  var KNOWN = { ai:"AI",gvi:"GVI",fdk:"FDK",us:"US",usa:"USA",uk:"UK",eu:"EU",gdp:"GDP",ceo:"CEO",cfo:"CFO",gpu:"GPU",cpu:"CPU",amd:"AMD",ipo:"IPO",ii:"II",iii:"III",iv:"IV",vi:"VI",vii:"VII",viii:"VIII",ix:"IX",q1:"Q1",q2:"Q2",q3:"Q3",q4:"Q4" };
  var tokens = s.split(/(\s+)/);
  var n = s.trim().split(/\s+/).length;
  var idx = 0;
  var breaker = false; // a colon or dash just before → capitalize the next word
  return tokens.map(function (tok) {
    if (tok === "" || /^\s+$/.test(tok)) return tok;
    idx++;
    var m = tok.match(/^([^A-Za-z0-9]*)([\s\S]*?)([^A-Za-z0-9]*)$/);
    var pre = m[1], core = m[2], post = m[3];
    if (!core) { if (/[:—–]/.test(tok)) breaker = true; return tok; }
    var forceCap = breaker || /[:—–]/.test(pre);
    breaker = /[:—–]/.test(post);
    var lower = core.toLowerCase();
    if (KNOWN[lower]) return pre + KNOWN[lower] + post;
    if (!allCaps && /[A-Z]/.test(core.slice(1))) return pre + core + post; // proper noun / acronym
    var isEdge = (idx === 1 || idx === n || forceCap);
    if (!isEdge && MINOR[lower]) return pre + lower + post;
    return pre + lower.charAt(0).toUpperCase() + lower.slice(1) + post;
  }).join("");
}

// Choose the edition for a given time, from CONFIG.EDITIONS (by TIMEZONE hour).
function editionFor_(date) {
  var eds = CONFIG.EDITIONS || [];
  var h = Number(Utilities.formatDate(date || new Date(), CONFIG.TIMEZONE || "Etc/UTC", "H"));
  var pick = eds[0] || { slot: "Midday Pulse", label: "Midday Pulse" };
  for (var i = 0; i < eds.length; i++) { if (h >= eds[i].from) pick = eds[i]; }
  return pick;
}

// The forwardable/copyable message, from CONFIG.SHARE_TEMPLATE.
function buildShare_(title, url, edition) {
  return String(CONFIG.SHARE_TEMPLATE || "«{title}»\n\n{url}")
    .replace(/\{edition\}/g, escapeHtml_(edition || ""))
    .replace(/\{title\}/g, escapeHtml_(title))
    .replace(/\{url\}/g, url);
}

/* ==================== DIAGNOSTICS ==================== */

function getMe() { Logger.log("getMe → " + tgApi_("getMe", {})); }
function getWebhookInfo() { Logger.log("getWebhookInfo → " + tgApi_("getWebhookInfo", {})); }
// Health check if you ever deploy this as a web app (not required for polling).
function doGet() {
  return ContentService
    .createTextOutput(JSON.stringify({ ok: true, service: "FDK Telegram publisher (polling)", ready: true }))
    .setMimeType(ContentService.MimeType.JSON);
}

/* ==================== CONTENT EXTRACTION ==================== */

function extractContent_(msg) {
  // 1) A document attachment (Word / PDF / txt)
  if (msg.document) {
    var d = msg.document;
    var blob = tgDownload_(d.file_id, d.file_name);
    if (blob) {
      var txt = extractFromBlob_(blob, d.file_name || "adjunto", d.mime_type || "");
      if (txt && txt.trim()) {
        var cap = String(msg.caption || "").trim();
        return { text: txt, title: cap || "", source: "documento (" + (d.file_name || "adjunto") + ")" };
      }
    }
    var cap2 = String(msg.caption || "").trim();
    if (cap2) return { text: cap2, title: "", source: "pie del documento" };
  }
  // 2) Plain text message
  return { text: String(msg.text || "").trim(), title: "", source: "mensaje de texto" };
}

function extractFromBlob_(blob, name, mime) {
  var lower = String(name || "").toLowerCase();
  var type = String(mime || "");

  if (lower.match(/\.txt$/) || type.indexOf("text/plain") === 0) {
    try { return blob.getDataAsString(); } catch (e) { return null; }
  }

  var isDoc = lower.match(/\.docx?$/) || type.indexOf("word") !== -1 ||
              type.indexOf("officedocument.wordprocessing") !== -1;
  var isPdf = lower.match(/\.pdf$/) || type === "application/pdf";
  if (!isDoc && !isPdf) return null;

  // Convert to a temporary Google Doc (OCR for PDFs), read its text, delete it.
  // Requires the advanced "Drive API" service (version 2) to be enabled.
  var tmp = null;
  try {
    tmp = Drive.Files.insert(
      { title: "tmp-publish", mimeType: "application/vnd.google-apps.document" },
      blob,
      { convert: true, ocr: !!isPdf, ocrLanguage: "es" }
    );
    return DocumentApp.openById(tmp.id).getBody().getText();
  } catch (e) {
    Logger.log("documento no convertible: " + name + " → " + e);
    return null;
  } finally {
    if (tmp && tmp.id) { try { Drive.Files.remove(tmp.id); } catch (e2) {} }
  }
}

/* ==================== TELEGRAM API ==================== */

function tgToken_() {
  if (CONFIG.TELEGRAM_TOKEN) return CONFIG.TELEGRAM_TOKEN;
  var p = PropertiesService.getScriptProperties().getProperty("TELEGRAM_TOKEN");
  if (!p) throw new Error("TELEGRAM_TOKEN no configurado (CONFIG o Script Properties).");
  return p;
}

function tgApi_(method, params) {
  var res = UrlFetchApp.fetch("https://api.telegram.org/bot" + tgToken_() + "/" + method, {
    method: "post", contentType: "application/json",
    payload: JSON.stringify(params || {}), muteHttpExceptions: true,
  });
  return res.getContentText();
}

function tgSend_(chatId, text) {
  if (!chatId) return;
  tgApi_("sendMessage", { chat_id: chatId, text: text, parse_mode: "HTML", disable_web_page_preview: false });
}

function tgSendWithButton_(chatId, text, buttonText, buttonUrl) {
  if (!chatId) return;
  tgApi_("sendMessage", {
    chat_id: chatId, text: text, parse_mode: "HTML", disable_web_page_preview: true,
    reply_markup: { inline_keyboard: [[{ text: buttonText, url: buttonUrl }]] },
  });
}

// Download a Telegram file (getFile → download) as a Blob.
function tgDownload_(fileId, name) {
  try {
    var info = JSON.parse(tgApi_("getFile", { file_id: fileId }));
    var fp = info && info.result && info.result.file_path;
    if (!fp) return null;
    var res = UrlFetchApp.fetch("https://api.telegram.org/file/bot" + tgToken_() + "/" + fp,
      { muteHttpExceptions: true });
    if (res.getResponseCode() !== 200) return null;
    var blob = res.getBlob();
    if (name) blob.setName(name);
    return blob;
  } catch (e) { Logger.log("tgDownload_ error: " + e); return null; }
}

/* ==================== GITHUB ==================== */

function readToken_() {
  if (CONFIG.GITHUB_TOKEN) return CONFIG.GITHUB_TOKEN;
  var prop = PropertiesService.getScriptProperties().getProperty("GITHUB_TOKEN");
  if (!prop) throw new Error("GITHUB_TOKEN no configurado (CONFIG o Script Properties).");
  return prop;
}

// If the site set the draft aside (drafts/rejected/<file>), its reason
// (front-matter "rejected:"), "" when none is given; null when not rejected.
function rejectedReason_(file) {
  var res = UrlFetchApp.fetch("https://api.github.com/repos/" + CONFIG.GITHUB_REPO + "/contents/drafts/rejected/" +
    encodeURIComponent(file) + "?ref=" + encodeURIComponent(CONFIG.GITHUB_BRANCH), {
    method: "get", muteHttpExceptions: true,
    headers: { Authorization: "Bearer " + readToken_(), Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
  });
  if (res.getResponseCode() !== 200) return null;
  var txt = Utilities.newBlob(Utilities.base64Decode(JSON.parse(res.getContentText()).content.replace(/\s/g, ""))).getDataAsString("UTF-8");
  var m = txt.match(/^rejected:\s*(.+)$/m);
  return m ? m[1].trim() : "";
}

function commitFile_(filePath, contentStr, message) {
  var token = readToken_();
  var api = "https://api.github.com/repos/" + CONFIG.GITHUB_REPO + "/contents/" + encodeURI(filePath);
  var headers = {
    Authorization: "Bearer " + token,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  var sha = null;
  var getRes = UrlFetchApp.fetch(api + "?ref=" + encodeURIComponent(CONFIG.GITHUB_BRANCH), {
    method: "get", headers: headers, muteHttpExceptions: true,
  });
  if (getRes.getResponseCode() === 200) sha = JSON.parse(getRes.getContentText()).sha;

  var payload = {
    message: message,
    content: Utilities.base64Encode(contentStr, Utilities.Charset.UTF_8),
    branch: CONFIG.GITHUB_BRANCH,
  };
  if (sha) payload.sha = sha;

  var putRes = UrlFetchApp.fetch(api, {
    method: "put", headers: headers, contentType: "application/json",
    payload: JSON.stringify(payload), muteHttpExceptions: true,
  });
  var code = putRes.getResponseCode();
  if (code !== 200 && code !== 201) throw new Error("GitHub " + code + ": " + putRes.getContentText());
}

/* ==================== HELPERS ==================== */

function helpText_() {
  var b = escapeHtml_(CONFIG.BRAND_NAME);
  if (CONFIG.LANG === "en") {
    return "👋 <b>" + b + " — publisher</b>\n\n" +
      "To publish a note, send me:\n" +
      "• <b>Text:</b> the <u>title on the 1st line</u> and the article below, or\n" +
      "• <b>A document</b> (.docx, .pdf or .txt) with the title as the caption.\n\n" +
      "In ~1–2 min I'll message you here with the link, ready to share.\n\n" +
      "🗑️ <b>Delete a note:</b> <code>delete note: &lt;url or slug&gt;</code>\n" +
      "(also works: <code>remove</code> · or just paste the note's link)\n\n" +
      "Commands: /id (your id) · /help (this help)";
  }
  return "👋 <b>" + b + " — publisher</b>\n\n" +
    "Per pubblicare una nota, inviami:\n" +
    "• <b>Testo:</b> il <u>titolo nella 1ª riga</u> e l'articolo sotto, oppure\n" +
    "• <b>Un documento</b> (.docx, .pdf o .txt) con il titolo come didascalia.\n\n" +
    "In ~1–2 min ti scrivo qui con il link, pronto da condividere.\n\n" +
    "🗑️ <b>Eliminare una nota:</b> <code>elimina nota: &lt;url o slug&gt;</code>\n" +
    "(vanno bene anche: <code>cancella</code> · <code>delete</code> · o incolla il link della nota)\n\n" +
    "Comandi: /id (il tuo id) · /help (questo aiuto)";
}

// Extract a slug from a /borrar argument: a full note URL or a bare slug.
function slugFromArg_(arg) {
  arg = String(arg || "").trim();
  if (!arg) return "";
  arg = arg.replace(/^https?:\/\/[^\/]+/i, "");   // drop scheme + host if a URL
  var seg = arg.split(/[\/?#]/).filter(Boolean).pop() || arg; // last path segment
  return String(seg).toLowerCase()
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

function kebab_(s) {
  return String(s).toLowerCase()
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .replace(/[’'"]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function todayParts_() { return dateParts_(new Date()); }

function dateParts_(d) {
  var tz = CONFIG.TIMEZONE || "Etc/UTC";
  return {
    iso: Utilities.formatDate(d, tz, "yyyy-MM-dd"),
    pretty: Utilities.formatDate(d, tz, "MMMM d, yyyy"),
  };
}

function escapeHtml_(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
