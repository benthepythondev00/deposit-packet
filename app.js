import { PDFDocument, StandardFonts, rgb } from "./vendor/pdf-lib.esm.min.js";

const Engine = window.DepositPacketEngine;
if (!Engine) throw new Error("Deposit Packet engine failed to load");

const ATTRIBUTION_KEYS = ["gclid", "fbclid", "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"];
const STORAGE_KEY = "dp_first_touch";
const PASS_KEY = "dp_pass_hash";
const LIFETIME_SEC = 30 * 86400;

const state = {
  product: null,
  statesData: null,
  data: null,
  rows: [],
  runMode: "sample",
  unlocked: false,
  objectUrls: [],
  touchParams: {},
  analysis: null,
  demoLoadedTracked: false,
  realFileTracked: false,
  pricingTracked: false,
  reviewResolvedTracked: false,
  downloadUrl: null
};

const $ = id => document.getElementById(id);
const esc = value => String(value == null ? "" : value).replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
const fmtBytes = n => {
  const size = Number(n) || 0;
  if (size < 1024) return size + " B";
  if (size < 1024 * 1024) return Math.round(size / 1024) + " KB";
  return (size / (1024 * 1024)).toFixed(1) + " MB";
};
const centsToInput = c => (Number(c || 0) / 100).toFixed(2);

function isSyntheticProbe() {
  const q = new URLSearchParams(location.search);
  return q.has("probe") || q.has("is_probe") || q.has("synthetic");
}

async function sha256Hex(input) {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  if (window.crypto && window.crypto.subtle) {
    const buf = await window.crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, "0")).join("");
  }
  return "sha256-unavailable";
}

function readFirstTouch() {
  const saved = [];
  try { saved.push(localStorage.getItem(STORAGE_KEY)); } catch {}
  try { saved.push(sessionStorage.getItem(STORAGE_KEY)); } catch {}
  const now = Date.now();
  const query = new URLSearchParams(location.search);
  const incoming = {};
  for (const k of ATTRIBUTION_KEYS) {
    const v = (query.get(k) || "").trim();
    if (v) incoming[k] = v.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 200);
  }
  let existing = null;
  for (const raw of saved) {
    if (!raw) continue;
    try {
      const obj = JSON.parse(raw);
      if (obj && obj.expires > now && obj.params) { existing = obj; break; }
    } catch {}
  }
  const hasFreshClickId = Boolean(incoming.gclid || incoming.fbclid);
  const hasIncomingPaid = Boolean(incoming.gclid || incoming.fbclid || incoming.utm_campaign);
  const hasExistingPaid = Boolean(existing && (existing.params.gclid || existing.params.fbclid || existing.params.utm_campaign));
  let chosen;
  if (!existing || hasFreshClickId || (hasIncomingPaid && !hasExistingPaid)) {
    const params = Object.assign({}, incoming);
    if (document.referrer) {
      try {
        if (new URL(document.referrer).host !== location.host) params.referrer = document.referrer.slice(0, 240);
      } catch {}
    }
    params.landing_path = location.pathname.slice(0, 180);
    chosen = { params, expires: now + LIFETIME_SEC * 1000 };
  } else {
    chosen = existing;
  }
  const raw = JSON.stringify(chosen);
  try { localStorage.setItem(STORAGE_KEY, raw); } catch {}
  try { sessionStorage.setItem(STORAGE_KEY, raw); } catch {}
  return chosen.params;
}

function track(eventName, detail) {
  if (isSyntheticProbe()) return;
  window.dataLayer = window.dataLayer || [];
  const payload = Object.assign({ event: eventName, page_path: location.pathname, run_mode: state.runMode }, detail || {});
  if (state.touchParams.gclid) payload.gclid = state.touchParams.gclid;
  if (state.touchParams.utm_source) payload.utm_source = state.touchParams.utm_source;
  if (state.touchParams.utm_campaign) payload.utm_campaign = state.touchParams.utm_campaign;
  window.dataLayer.push(payload);
}

function trackOnce(key, eventName, detail) {
  if (state[key]) return;
  state[key] = true;
  track(eventName, detail);
}

function refreshCheckoutLinks() {
  const url = state.product && state.product.checkout_url ? state.product.checkout_url : "";
  document.querySelectorAll(".js-checkout").forEach(link => {
    let href = "#pricing";
    if (url) {
      try {
        const target = new URL(url);
        for (const key of ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"]) {
          if (state.touchParams[key]) target.searchParams.set(key, state.touchParams[key]);
        }
        if (!target.searchParams.has("utm_source")) target.searchParams.set("utm_source", "deposit-packet");
        if (!target.searchParams.has("utm_campaign")) target.searchParams.set("utm_campaign", "deposit-packet-validation");
        href = target.href;
      } catch { href = url; }
    }
    link.href = href;
  });
}

function applyAttribution() {
  state.touchParams = readFirstTouch();
  refreshCheckoutLinks();
}

function loadDemo() {
  state.data = Engine.demoCase();
  state.rows = Engine.parseStatement(state.data.statementText).map((row, i) => ({ ...row, id: "d" + (i + 1) }));
  state.runMode = "sample";
  state.data.photos = Engine.demoCase().photos;
  state.data.receipts = Engine.demoCase().receipts;
  state.data.payments = Engine.demoCase().payments;
  state.data.statementSha256 = "";
  Promise.all([
    ...state.data.photos.map(async p => { p.sha256 = await sha256Hex("demo-photo:" + p.name + ":" + p.size); }),
    ...state.data.receipts.map(async r => { r.sha256 = await sha256Hex("demo-receipt:" + r.name + ":" + r.size); }),
    ...state.data.payments.map(async pay => { pay.sha256 = await sha256Hex("demo-payment:" + pay.date + ":" + pay.amountCents); }),
    (async () => { state.data.statementSha256 = await sha256Hex("demo-statement:" + state.data.statementText); })()
  ]).then(() => { if (state.runMode === "sample") renderAll(true); }).catch(() => {});
  syncCaseInputs();
  $("statement-file-status").textContent = "Sample statement loaded.";
  syncEvidenceInputs();
  state.analysis = null;
  renderAll(true);
  trackOnce("demoLoadedTracked", "demo_loaded", { state: state.data.state });
  trackOnce("reviewResolvedTracked", "review_queue_resolved", { flag_count: state.analysis ? state.analysis.flags.length : 0, disputed_cents: state.analysis ? state.analysis.summary.disputedCents : 0 });
}

function syncCaseInputs() {
  $("state-select").value = state.data.state || "CA";
  $("move-out-date").value = state.data.moveOutDate || "";
  $("statement-date").value = state.data.statementDate || "";
  $("tenancy-start").value = state.data.tenancyStartDate || "";
  $("deposit-amount").value = centsToInput(state.data.depositAmountCents || 0);
  $("statement-text").value = state.data.statementText || "";
}

function syncEvidenceInputs() {
  $("photo-count").textContent = state.data.photos.length + (state.data.photos.length && state.data.photos.every(p => p.isSample) ? " sample photos" : " local photos");
  $("receipt-count").textContent = state.data.receipts.length + (state.data.receipts.length && state.data.receipts.every(r => r.isSample) ? " sample receipt" : " local receipts");
  $("payment-count").textContent = state.data.payments.length + " rows";
}

function renderStateSelect() {
  const select = $("state-select");
  const states = (state.statesData && state.statesData.states) || [];
  select.innerHTML = states.map(s => `<option value="${esc(s.postal)}">${esc(s.name)}</option>`).join("");
  select.value = (state.data && state.data.state) || "CA";
}

function renderStateCard() {
  const stateRule = state.analysis ? state.analysis.state : Engine.stateFor(state.data.state, state.statesData && state.statesData.states);
  if (!stateRule) return;
  $("state-card").innerHTML = `
    <strong>${esc(stateRule.name)} reference</strong> (checked ${esc(state.statesData && state.statesData.checked_on || "2026-12-22")})
    <div class="state-grid">
      <span><b>Return deadline:</b> ${esc(stateRule.deadline)}</span>
      <span><b>Deposit cap:</b> ${esc(stateRule.cap)}</span>
      <span><b>Penalty:</b> ${esc(stateRule.penalty)}</span>
      <span><b>Interest:</b> ${esc(stateRule.interest)}</span>
      <span><b>Statute:</b> ${esc(stateRule.statute)}</span>
      <span><b>Small claims:</b> ${esc(stateRule.small_claims)}</span>
    </div>
    <p class="hint" style="margin-top:8px">${esc(state.statesData && state.statesData.source_note || "")}</p>`;
}

function renderPhotoList() {
  const host = $("photo-list");
  if (!state.data.photos.length) {
    host.innerHTML = '<p class="empty-note">No photos added yet. Add your move-in and move-out photos for each room.</p>';
    return;
  }
  host.innerHTML = state.data.photos.map((p, index) => `
    <div class="evidence-row" data-kind="photo" data-index="${index}">
      <div>
        <div class="file-name">${esc(p.name || "Photo " + (index + 1))}</div>
        <div class="file-meta">${esc(p.type || "image")} · ${fmtBytes(p.size)} · ${p.sha256 ? esc(p.sha256.slice(0, 12)) + "…" : "hash pending"}</div>
      </div>
      <button type="button" class="row-remove" data-remove="photo" data-index="${index}">Remove</button>
      <div class="evidence-fields">
        <label>Room<input type="text" data-field="room" data-kind="photo" data-index="${index}" value="${esc(p.room || "")}" placeholder="Bedroom"></label>
        <label>Stage<select data-field="stage" data-kind="photo" data-index="${index}">
          <option value="move-in"${p.stage === "move-in" ? " selected" : ""}>Move-in</option>
          <option value="move-out"${p.stage !== "move-in" ? " selected" : ""}>Move-out</option>
        </select></label>
        <label>Photo date<input type="date" data-field="date" data-kind="photo" data-index="${index}" value="${esc(p.date || "")}"></label>
        <label>File label<input type="text" data-field="name" data-kind="photo" data-index="${index}" value="${esc(p.name || "")}"></label>
      </div>
    </div>`).join("");
}

function renderReceiptList() {
  const host = $("receipt-list");
  if (!state.data.receipts.length) {
    host.innerHTML = '<p class="empty-note">No receipts or invoices added yet. Drop the landlord invoice or your repair receipt.</p>';
    return;
  }
  host.innerHTML = state.data.receipts.map((r, index) => `
    <div class="evidence-row" data-kind="receipt" data-index="${index}">
      <div>
        <div class="file-name">${esc(r.name || "Receipt " + (index + 1))}</div>
        <div class="file-meta">${esc(r.type || "file")} · ${fmtBytes(r.size)} · ${r.sha256 ? esc(r.sha256.slice(0, 12)) + "…" : "hash pending"}</div>
      </div>
      <button type="button" class="row-remove" data-remove="receipt" data-index="${index}">Remove</button>
      <div class="evidence-fields">
        <label>Description<input type="text" data-field="description" data-kind="receipt" data-index="${index}" value="${esc(r.description || "")}"></label>
        <label>Amount (USD)<input type="number" min="0" step="0.01" data-field="amount" data-kind="receipt" data-index="${index}" value="${centsToInput(r.amountCents || 0)}"></label>
        <label>Date<input type="date" data-field="date" data-kind="receipt" data-index="${index}" value="${esc(r.date || "")}"></label>
        <label>File label<input type="text" data-field="name" data-kind="receipt" data-index="${index}" value="${esc(r.name || "")}"></label>
      </div>
    </div>`).join("");
}

function renderPaymentList() {
  const host = $("payment-list");
  if (!state.data.payments.length) {
    host.innerHTML = '<p class="empty-note">No payment records added yet. Add the deposit payment and recent rent payments.</p>';
    return;
  }
  host.innerHTML = state.data.payments.map((p, index) => `
    <div class="evidence-row" data-kind="payment" data-index="${index}">
      <div>
        <div class="file-name">${esc(p.type === "deposit" ? "Security deposit" : p.type === "rent" ? "Rent payment" : "Payment")} · ${Engine.money(p.amountCents || 0)}</div>
        <div class="file-meta">${esc(p.date || "")} · ${esc(p.method || "method not set")} · ${p.sha256 ? esc(p.sha256.slice(0, 12)) + "…" : "hash pending"}</div>
      </div>
      <button type="button" class="row-remove" data-remove="payment" data-index="${index}">Remove</button>
      <div class="evidence-fields">
        <label>Date<input type="date" data-field="date" data-kind="payment" data-index="${index}" value="${esc(p.date || "")}"></label>
        <label>Type<select data-field="type" data-kind="payment" data-index="${index}">
          <option value="deposit"${p.type === "deposit" ? " selected" : ""}>Deposit</option>
          <option value="rent"${p.type === "rent" ? " selected" : ""}>Rent</option>
          <option value="other"${p.type !== "deposit" && p.type !== "rent" ? " selected" : ""}>Other</option>
        </select></label>
        <label>Amount (USD)<input type="number" min="0" step="0.01" data-field="amount" data-kind="payment" data-index="${index}" value="${centsToInput(p.amountCents || 0)}"></label>
        <label>Method / reference<input type="text" data-field="method" data-kind="payment" data-index="${index}" value="${esc((p.method || "") + (p.reference ? " / " + p.reference : ""))}"></label>
      </div>
    </div>`).join("");
}

function renderDeductionTable() {
  const tbody = $("deduction-tbody");
  if (!state.analysis || !state.analysis.rows.length) {
    tbody.innerHTML = '<tr><td colspan="5">No deduction lines parsed yet. Edit the statement text above and apply it.</td></tr>';
    return;
  }
  tbody.innerHTML = state.analysis.rows.map((row, index) => {
    const categoryOptions = Object.entries(Engine.CATEGORIES).map(([key, label]) =>
      `<option value="${esc(key)}"${row.category === key ? " selected" : ""}>${esc(label)}</option>`).join("");
    const decisionOptions = Object.entries(Engine.DECISIONS).map(([key, label]) =>
      `<option value="${esc(key)}"${row.decision === key ? " selected" : ""}>${esc(label)}</option>`).join("");
    const flags = row.flags.map(f => `<span class="flag-chip">${esc(f.code.replace(/_/g, " "))}</span>`).join("");
    const evidence = [
      "EX-001",
      ...row.matchedPhotoIds.map(id => {
        const p = state.data.photos.find(x => x.id === id);
        return p ? "Photo: " + (p.room || "room") + " (" + (p.stage || "") + ")" : "";
      }),
      ...row.matchedReceiptIds.map(id => {
        const r = state.data.receipts.find(x => x.id === id);
        return r ? "Receipt: " + r.name : "";
      })
    ].filter(Boolean).map(text => `<span class="evidence-chip">${esc(text)}</span>`).join("");
    return `<tr data-row-index="${index}">
      <td class="desc-cell">
        <label class="sr-only" for="row-desc-${index}">Deduction description</label>
        <input id="row-desc-${index}" type="text" data-field="description" data-row="${index}" value="${esc(row.description)}">
      </td>
      <td class="amount-cell">
        <label class="sr-only" for="row-amount-${index}">Amount</label>
        <input id="row-amount-${index}" type="number" min="0" step="0.01" data-field="amount" data-row="${index}" value="${centsToInput(row.amountCents)}">
      </td>
      <td>
        <label class="sr-only" for="row-cat-${index}">Category</label>
        <select id="row-cat-${index}" data-field="category" data-row="${index}">${categoryOptions}</select>
      </td>
      <td>
        <label class="sr-only" for="row-dec-${index}">Decision</label>
        <select id="row-dec-${index}" data-field="decision" data-row="${index}">${decisionOptions}</select>
      </td>
      <td><div>${evidence}</div><div>${flags}</div></td>
    </tr>`;
  }).join("");
}

function renderSummary() {
  const a = state.analysis;
  if (!a) return;
  $("sum-deductions").textContent = Engine.money(a.summary.totalDeductionsCents);
  $("sum-disputed").textContent = Engine.money(a.summary.disputedCents);
  $("sum-accepted").textContent = Engine.money(a.summary.acceptedCents);
  $("sum-missing-proof").textContent = String(a.summary.missingProofCount);
  const box = $("deadline-box");
  box.classList.remove("is-late", "is-ok");
  if (a.deadline.deadlineDays == null) {
    $("deadline-badge").className = "badge";
    $("deadline-badge").textContent = "No fixed deadline";
    $("deadline-detail").textContent = a.deadline.daysAfterMoveOut == null ? "Add the move-out and statement dates." : "The compiled table lists no statutory return deadline for " + a.state.name + ". Check the statute for the current rule.";
  } else if (a.deadline.late) {
    box.classList.add("is-late");
    $("deadline-badge").className = "badge badge-alert";
    $("deadline-badge").textContent = "Late by " + a.deadline.daysLate + " days";
    $("deadline-detail").textContent = "Statement dated " + a.deadline.daysAfterMoveOut + " calendar days after move-out against a " + a.deadline.deadlineDays + (a.deadline.deadlineKind === "business" ? " business" : " calendar") + "-day " + a.state.name + " deadline (" + a.deadline.statute + ").";
  } else {
    box.classList.add("is-ok");
    $("deadline-badge").className = "badge badge-ok";
    $("deadline-badge").textContent = "Within " + a.deadline.deadlineDays + " days";
    $("deadline-detail").textContent = "Statement dated " + (a.deadline.daysAfterMoveOut == null ? "unknown" : a.deadline.daysAfterMoveOut + " days after move-out") + " against a " + a.deadline.deadlineDays + (a.deadline.deadlineKind === "business" ? " business" : " calendar") + "-day " + a.state.name + " deadline (" + a.deadline.statute + ").";
  }
  const penalty = $("penalty-note");
  if (a.summary.disputedCents > 0 && a.summary.statutoryPenaltyMultiplier > 1) {
    penalty.textContent = "Potential statutory penalty if bad faith: up to " + a.summary.statutoryPenaltyMultiplier + "x the disputed amount (" + Engine.money(a.summary.statutoryPenaltyMaxCents) + ") under " + a.state.statute + ", plus actual damages where allowed. Verify current law.";
  } else if (a.summary.disputedCents > 0) {
    penalty.textContent = "The compiled state table lists no multiplier penalty; you may still recover the amount wrongly withheld. Verify current law.";
  } else {
    penalty.textContent = "Mark at least one line as disputed to see the disputed total and any statutory penalty reference.";
  }
  $("review-count").textContent = a.flags.length + (a.flags.length === 1 ? " flag" : " flags");
  $("review-list").innerHTML = a.flags.length
    ? a.flags.map(f => `<li class="${esc(f.severity || "info")}">${esc(f.message)}</li>`).join("")
    : '<li class="low">No review flags on the current inputs.</li>';
  renderStateCard();
  renderPassState();
}

function renderPassState() {
  const passStatus = $("pass-status");
  const fullBtn = $("btn-download-packet");
  const msg = $("pass-message");
  if (state.unlocked) {
    passStatus.textContent = "Unlocked";
    passStatus.className = "badge badge-ok";
    fullBtn.dataset.pass = "true";
    fullBtn.textContent = "Download full packet PDF";
    $("checkout-link").textContent = "Pass active on this browser";
    if (!msg.textContent) msg.textContent = "Pass active on this browser. Export the full packet below.";
  } else {
    passStatus.textContent = "Locked";
    passStatus.className = "badge";
    fullBtn.dataset.pass = "false";
    fullBtn.textContent = "Download full packet (pass)";
    $("checkout-link").textContent = "Get the $39 pass";
  }
}

function computeAnalysis() {
  const data = {
    ...state.data,
    deductions: state.rows.map(r => ({
      id: r.id,
      description: r.description,
      amountCents: r.amountCents,
      category: r.category,
      decision: r.decision
    })),
    photos: state.data.photos,
    receipts: state.data.receipts,
    payments: state.data.payments
  };
  state.analysis = Engine.analyze(data, state.statesData && state.statesData.states);
  state.rows = state.analysis.rows.map(r => ({
    id: r.id,
    description: r.description,
    amountCents: r.amountCents,
    category: r.category,
    decision: r.decision
  }));
}

function renderAll(skipSummary) {
  if (!state.analysis) computeAnalysis();
  renderPhotoList();
  renderReceiptList();
  renderPaymentList();
  renderDeductionTable();
  renderSummary();
  syncEvidenceInputs();
  if (!skipSummary) {
    trackOnce("reviewResolvedTracked", "review_queue_resolved", { flag_count: state.analysis.flags.length, disputed_cents: state.analysis.summary.disputedCents });
  }
}

function applyEditedStatement() {
  const text = $("statement-text").value || "";
  const parsed = Engine.parseStatement(text);
  if (!parsed.length) {
    $("statement-file-status").textContent = "Could not read any line with a description and amount. Use one line per row such as: Bedroom carpet replacement 650.00";
    return;
  }
  state.data.statementText = text;
  state.rows = parsed.map((row, i) => ({ ...row, id: "d" + (i + 1) }));
  state.data.statementSha256 = "";
  sha256Hex("statement:" + text).then(h => { state.data.statementSha256 = h; }).catch(() => {});
  state.reviewResolvedTracked = false;
  computeAnalysis();
  renderAll(false);
}

function onCaseChange() {
  state.data.state = $("state-select").value || "CA";
  state.data.moveOutDate = $("move-out-date").value;
  state.data.statementDate = $("statement-date").value;
  state.data.tenancyStartDate = $("tenancy-start").value;
  state.data.depositAmountCents = Engine.parseCents($("deposit-amount").value);
  state.reviewResolvedTracked = false;
  computeAnalysis();
  renderAll(false);
}

function parseExifDate(buffer) {
  try {
    const view = new DataView(buffer);
    if (view.getUint16(0) !== 0xffd8) return null;
    let offset = 2;
    while (offset + 10 < view.byteLength) {
      if (view.getUint8(offset) !== 0xff) break;
      const marker = view.getUint8(offset + 1);
      if (marker === 0xda || marker === 0xd9) break;
      const len = view.getUint16(offset + 2);
      if (marker === 0xe1) {
        let p = offset + 4;
        if (view.getUint32(p) === 0x45786966 && view.getUint16(p + 4) === 0x0000) {
          p += 6;
          const tiff = p;
          const endian = view.getUint16(p);
          const little = endian === 0x4949;
          const r16 = o => view.getUint16(o, little);
          const r32 = o => view.getUint32(o, little);
          if (r16(tiff + 2) !== 0x002a) return null;
          const ifd0 = tiff + r32(tiff + 4);
          const count = r16(ifd0);
          let exifIfd = null;
          for (let i = 0; i < count; i += 1) {
            const entry = ifd0 + 2 + i * 12;
            const tag = r16(entry);
            if (tag === 0x8769) exifIfd = tiff + r32(entry + 8);
          }
          if (!exifIfd) return null;
          const exifCount = r16(exifIfd);
          for (let i = 0; i < exifCount; i += 1) {
            const entry = exifIfd + 2 + i * 12;
            if (r16(entry) === 0x9003) {
              const ptr = tiff + r32(entry + 8);
              let text = "";
              for (let j = 0; j < 19; j += 1) {
                const ch = view.getUint8(ptr + j);
                if (!ch) break;
                text += String.fromCharCode(ch);
              }
              const m = text.match(/^(\d{4}):(\d{2}):(\d{2})/);
              if (m) return `${m[1]}-${m[2]}-${m[3]}`;
            }
          }
          return null;
        }
      }
      offset += 2 + len;
    }
  } catch {}
  return null;
}

function inferRoom(name) {
  const n = String(name || "").toLowerCase();
  if (/bed\s*room|bedroom/.test(n)) return "Bedroom";
  if (/living|lounge/.test(n)) return "Living room";
  if (/kitchen/.test(n)) return "Kitchen";
  if (/bath|toilet/.test(n)) return "Bathroom";
  if (/hall|corridor/.test(n)) return "Hallway";
  if (/balcon|patio|yard/.test(n)) return "Balcony";
  return "Room";
}

function inferStage(name) {
  const n = String(name || "").toLowerCase();
  return /move[\s_-]*in|before|initial|start/.test(n) ? "move-in" : "move-out";
}

function lastModifiedDate(file) {
  try {
    const d = new Date(file.lastModified || Date.now());
    return d.toISOString().slice(0, 10);
  } catch { return ""; }
}

async function readFileText(file) {
  const name = (file.name || "").toLowerCase();
  if (file.type === "application/pdf" || name.endsWith(".pdf")) {
    const pdfjs = await import("./vendor/pdf.min.mjs");
    pdfjs.GlobalWorkerOptions.workerSrc = new URL("./vendor/pdf.worker.min.mjs", import.meta.url).href;
    const bytes = new Uint8Array(await file.arrayBuffer());
    const doc = await pdfjs.getDocument({ data: bytes }).promise;
    const lines = [];
    for (let p = 1; p <= doc.numPages; p += 1) {
      const page = await doc.getPage(p);
      const content = await page.getTextContent();
      let current = "";
      let lastY = null;
      for (const item of content.items || []) {
        const y = item.transform ? Math.round(item.transform[5]) : null;
        if (lastY !== null && y !== null && Math.abs(y - lastY) > 3 && current.trim()) {
          lines.push(current.trim());
          current = "";
        }
        current += item.str || "";
        lastY = y;
      }
      if (current.trim()) lines.push(current.trim());
    }
    return lines.join("\n");
  }
  return await file.text();
}

async function handleStatementFile(file) {
  if (!file) return;
  state.runMode = "real_file";
  trackRealFile();
  clearSampleEvidence();
  $("statement-file-status").textContent = "Reading " + file.name + " locally…";
  try {
    const text = await readFileText(file);
    const parsed = Engine.parseStatement(text);
    state.data.statementFileName = file.name;
    state.data.statementSha256 = await sha256Hex(await file.arrayBuffer());
    if (parsed.length) {
      state.data.statementText = parsed.map(r => r.description + "\t" + centsToInput(r.amountCents)).join("\n");
      state.rows = parsed.map((row, i) => ({ ...row, id: "d" + (i + 1) }));
      $("statement-text").value = state.data.statementText;
      $("statement-file-status").textContent = "Parsed " + parsed.length + " deduction line" + (parsed.length === 1 ? "" : "s") + " from " + file.name + " locally.";
    } else {
      state.data.statementText = text;
      $("statement-text").value = text;
      $("statement-file-status").textContent = "No rows were parsed automatically from " + file.name + ". Edit the text below and click Apply edited statement lines.";
    }
    state.reviewResolvedTracked = false;
    computeAnalysis();
    renderAll(false);
    syncCaseInputs();
  } catch (err) {
    $("statement-file-status").textContent = "Could not read " + file.name + " in this browser. Paste the deduction lines into the box instead.";
  }
}

function trackRealFile() {
  if (state.realFileTracked) return;
  state.realFileTracked = true;
  track("real_file_imported", { file_kind: "statement_or_evidence" });
}

function clearSampleEvidence() {
  if (state.data.photos.some(p => p.isSample)) state.data.photos = state.data.photos.filter(p => !p.isSample);
  if (state.data.receipts.some(r => r.isSample)) state.data.receipts = state.data.receipts.filter(r => !r.isSample);
  if (state.data.payments.some(p => p.isSample)) state.data.payments = state.data.payments.filter(p => !p.isSample);
}

async function handlePhotoFiles(files) {
  if (!files || !files.length) return;
  state.runMode = "real_file";
  trackRealFile();
  clearSampleEvidence();
  for (const file of Array.from(files)) {
    const id = "p" + Date.now() + "_" + Math.random().toString(16).slice(2, 8);
    let date = "";
    try {
      if (/jpe?g/i.test(file.type || file.name)) {
        const head = await file.slice(0, Math.min(file.size, 262144)).arrayBuffer();
        date = parseExifDate(head) || "";
      }
    } catch {}
    if (!date) date = lastModifiedDate(file);
    const sha256 = await sha256Hex(await file.arrayBuffer());
    state.data.photos.push({
      id,
      name: file.name,
      type: file.type || "image",
      size: file.size,
      room: inferRoom(file.name),
      stage: inferStage(file.name),
      date,
      sha256,
      file
    });
  }
  state.reviewResolvedTracked = false;
  computeAnalysis();
  renderAll(false);
}

async function handleReceiptFiles(files) {
  if (!files || !files.length) return;
  state.runMode = "real_file";
  trackRealFile();
  clearSampleEvidence();
  for (const file of Array.from(files)) {
    const id = "r" + Date.now() + "_" + Math.random().toString(16).slice(2, 8);
    const sha256 = await sha256Hex(await file.arrayBuffer());
    const amountMatch = String(file.name || "").replace(/,/g, "").match(/(\d+(?:\.\d{1,2})?)/);
    const amountCents = amountMatch ? Engine.parseCents(amountMatch[1]) : 0;
    state.data.receipts.push({
      id,
      name: file.name,
      type: file.type || "file",
      size: file.size,
      description: file.name.replace(/\.[a-z0-9]+$/i, "").replace(/[_-]+/g, " "),
      amountCents,
      date: lastModifiedDate(file),
      sha256,
      file
    });
  }
  state.reviewResolvedTracked = false;
  computeAnalysis();
  renderAll(false);
}

async function handlePaymentsFile(file) {
  if (!file) return;
  state.runMode = "real_file";
  trackRealFile();
  clearSampleEvidence();
  try {
    const text = await file.text();
    const parsed = Engine.parsePayments(text);
    if (!parsed.length) {
      $("payment-count").textContent = "No payment rows found in " + file.name;
      return;
    }
    for (const payment of parsed) {
      payment.id = "pay" + Date.now() + "_" + Math.random().toString(16).slice(2, 8);
      payment.sha256 = await sha256Hex("payment:" + payment.date + ":" + payment.type + ":" + payment.amountCents);
      state.data.payments.push(payment);
    }
    state.reviewResolvedTracked = false;
    computeAnalysis();
    renderAll(false);
  } catch {
    $("payment-count").textContent = "Could not read " + file.name;
  }
}

function addManualPhoto() {
  state.runMode = "real_file";
  state.data.photos.push({ id: "p" + Date.now(), name: "Photo " + (state.data.photos.length + 1), type: "image/jpeg", size: 0, room: "Room", stage: "move-out", date: "", sha256: "" });
  renderAll(true);
}

function addManualReceipt() {
  state.runMode = "real_file";
  state.data.receipts.push({ id: "r" + Date.now(), name: "Receipt " + (state.data.receipts.length + 1), type: "file", size: 0, description: "Receipt or invoice", amountCents: 0, date: "", sha256: "" });
  renderAll(true);
}

function addManualPayment() {
  state.runMode = "real_file";
  state.data.payments.push({ id: "pay" + Date.now(), date: "", type: "rent", amountCents: 0, method: "", reference: "", sha256: "" });
  renderAll(true);
}

function removeEvidence(kind, index) {
  if (kind === "photo") state.data.photos.splice(index, 1);
  if (kind === "receipt") state.data.receipts.splice(index, 1);
  if (kind === "payment") state.data.payments.splice(index, 1);
  state.reviewResolvedTracked = false;
  computeAnalysis();
  renderAll(false);
}

function onEvidenceFieldChange(event) {
  const field = event.target.dataset.field;
  const kind = event.target.dataset.kind;
  const index = Number(event.target.dataset.index);
  if (!field || !kind || Number.isNaN(index)) return;
  const collection = kind === "photo" ? state.data.photos : kind === "receipt" ? state.data.receipts : state.data.payments;
  const item = collection[index];
  if (!item) return;
  const value = event.target.value;
  if (field === "amount") item.amountCents = Engine.parseCents(value);
  else if (field === "method") {
    const parts = String(value).split("/");
    item.method = (parts.shift() || "").trim();
    item.reference = parts.join("/").trim();
  } else item[field] = value;
  if (kind === "receipt" && item.name && field === "name") item.name = value;
  state.reviewResolvedTracked = false;
  computeAnalysis();
  renderAll(false);
}

function onDeductionFieldChange(event) {
  const field = event.target.dataset.field;
  const index = Number(event.target.dataset.row);
  if (!field || Number.isNaN(index) || !state.rows[index]) return;
  if (field === "amount") state.rows[index].amountCents = Engine.parseCents(event.target.value);
  else state.rows[index][field] = event.target.value;
  if (field === "description" || field === "amount") {
    state.rows[index].category = null;
    state.rows[index].decision = null;
  }
  state.reviewResolvedTracked = false;
  computeAnalysis();
  renderAll(false);
}

function triggerDownload(filename, blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function wrapText(text, font, size, maxWidth) {
  const words = String(text == null ? "" : text).split(/\s+/).filter(Boolean);
  const lines = [];
  let line = "";
  for (const word of words) {
    const test = line ? line + " " + word : word;
    if (font.widthOfTextAtSize(test, size) <= maxWidth || !line) line = test;
    else { lines.push(line); line = word; }
  }
  if (line) lines.push(line);
  return lines.length ? lines : [""];
}

async function demoPhotoBytes(photo) {
  const canvas = document.createElement("canvas");
  canvas.width = 960;
  canvas.height = 640;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = photo.color || "#d9e6f2";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.strokeStyle = "#131a22";
  ctx.lineWidth = 18;
  ctx.strokeRect(9, 9, canvas.width - 18, canvas.height - 18);
  ctx.fillStyle = "#131a22";
  ctx.font = "bold 46px Arial, sans-serif";
  ctx.fillText(photo.room || "Room", 60, 130);
  ctx.font = "bold 30px Arial, sans-serif";
  ctx.fillText((photo.stage === "move-in" ? "Move-in" : "Move-out") + " condition", 60, 180);
  ctx.font = "26px Arial, sans-serif";
  ctx.fillText("Sample image · " + (photo.date || ""), 60, 225);
  ctx.strokeStyle = "rgba(19,26,34,.3)";
  ctx.lineWidth = 4;
  for (let i = 0; i < 6; i += 1) {
    const y = 300 + i * 36;
    ctx.beginPath();
    ctx.moveTo(60, y);
    ctx.lineTo(900 - i * 30, y);
    ctx.stroke();
  }
  const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
  return new Uint8Array(await blob.arrayBuffer());
}

async function imageBytes(file) {
  const mime = (file.type || "").toLowerCase();
  if (mime === "image/png" || mime === "image/jpeg") return new Uint8Array(await file.arrayBuffer());
  try {
    const bitmap = await createImageBitmap(file);
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext("2d").drawImage(bitmap, 0, 0);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
    return new Uint8Array(await blob.arrayBuffer());
  } catch {
    return null;
  }
}

async function buildPacketPdf(preview) {
  if (!state.analysis) computeAnalysis();
  const a = state.analysis;
  const exhibits = Engine.buildExhibits(state.data, a);
  const mapping = Engine.mapDeductionsToExhibits(a, exhibits);
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const mono = await pdf.embedFont(StandardFonts.Courier);
  const W = 612, H = 792, M = 46, BOTTOM = 56;
  const ink = rgb(0.075, 0.102, 0.133);
  const muted = rgb(0.34, 0.38, 0.43);
  const accent = rgb(0.78, 0.24, 0.07);
  const red = rgb(0.73, 0.17, 0.06);
  const pageFooterText = preview ? "FREE PREVIEW - watermarked. The $39 Evidence Packet Pass unlocks the full packet and manifest." : "Deposit Packet - self-help formatting tool only. Not legal advice.";
  let page;
  let y;
  function newPage(title) {
    page = pdf.addPage([W, H]);
    page.drawRectangle({ x: 0, y: H - 58, width: W, height: 58, color: ink });
    page.drawText("DEPOSIT PACKET", { x: M, y: H - 36, size: 13, font: bold, color: rgb(1, 1, 1) });
    page.drawText(preview ? "FREE PREVIEW" : "EVIDENCE PACKET", { x: W - M - (preview ? 82 : 112), y: H - 36, size: 10, font: mono, color: rgb(1, 0.72, 0.6) });
    if (title) page.drawText(title.slice(0, 78), { x: M, y: H - 82, size: 16, font: bold, color: ink });
    if (preview) {
      page.drawText("PREVIEW", { x: 110, y: 290, size: 92, font: bold, color: rgb(0.93, 0.86, 0.85), rotate: { type: "degrees", angle: 38 }, opacity: 0.55 });
    }
    page.drawText(pageFooterText, { x: M, y: 30, size: 7.5, font: font, color: muted });
    page.drawText("Page " + pdf.getPageCount(), { x: W - M - 46, y: 30, size: 7.5, font: mono, color: muted });
    y = H - 108;
  }
  function ensure(space) {
    if (y - space < BOTTOM) newPage("");
  }
  function write(text, opts) {
    const o = Object.assign({ size: 10, font: font, color: ink, gap: 4, x: M, maxWidth: W - M * 2 }, opts || {});
    const lines = wrapText(text, o.font, o.size, o.maxWidth);
    for (const line of lines) {
      ensure(o.size + o.gap);
      page.drawText(line, { x: o.x, y, size: o.size, font: o.font, color: o.color });
      y -= o.size + o.gap;
    }
  }
  function rule() {
    ensure(12);
    page.drawLine({ start: { x: M, y: y + 2 }, end: { x: W - M, y: y + 2 }, thickness: 1, color: rgb(0.78, 0.81, 0.84) });
    y -= 10;
  }

  // Page 1: cover summary
  newPage("");
  y = H - 120;
  page.drawText("Security deposit dispute evidence packet", { x: M, y, size: 24, font: bold, color: ink });
  y -= 34;
  page.drawText("State: " + a.state.name + "  |  Move-out: " + (state.data.moveOutDate || "-") + "  |  Statement: " + (state.data.statementDate || "-"), { x: M, y, size: 10, font: mono, color: muted });
  y -= 32;
  rule();
  write("Case summary", { size: 13, font: bold, gap: 8 });
  const summaryLines = [
    ["Deposit claimed", Engine.money(state.data.depositAmountCents || 0)],
    ["Total deductions listed", Engine.money(a.summary.totalDeductionsCents)],
    ["Lines marked to dispute (" + a.summary.disputedCount + ")", Engine.money(a.summary.disputedCents)],
    ["Lines accepted (" + a.summary.acceptedCount + ")", Engine.money(a.summary.acceptedCents)],
    ["Deduction lines missing a linked receipt", String(a.summary.missingProofCount)],
    ["Statement timing", a.deadline.deadlineDays == null ? "No fixed statutory deadline in compiled table" : a.deadline.late ? "Late by " + a.deadline.daysLate + " days (deadline " + a.deadline.deadlineDays + " days)" : "Within the " + a.deadline.deadlineDays + "-day deadline"],
    ["Statute reference", a.state.statute + "; checked " + (state.statesData && state.statesData.checked_on || "2026-12-22")]
  ];
  for (const [label, value] of summaryLines) {
    ensure(18);
    page.drawText(label, { x: M, y, size: 9.5, font: font, color: muted });
    page.drawText(value, { x: M + 270, y, size: 10, font: bold, color: ink });
    y -= 20;
  }
  y -= 8;
  rule();
  write("Statutory penalty reference (not legal advice)", { size: 12, font: bold, gap: 6 });
  if (a.summary.statutoryPenaltyMultiplier > 1 && a.summary.disputedCents > 0) {
    write("If a landlord acts in bad faith, " + a.state.name + " law may allow up to " + a.summary.statutoryPenaltyMultiplier + "x the disputed amount (" + Engine.money(a.summary.statutoryPenaltyMaxCents) + ") plus actual damages where the statute allows. Verify the current statute before filing.", { size: 9.5, color: ink, gap: 3 });
  } else {
    write("The compiled state table lists no fixed multiplier penalty. Verify the current statute and local court rules.", { size: 9.5, color: ink, gap: 3 });
  }
  y -= 14;
  rule();
  write("Self-help disclaimer", { size: 12, font: bold, gap: 6 });
  write("This packet formats and organizes your own records. It is not legal advice, not a court filing, and does not promise any outcome. Confirm deadlines, penalties and filing rules with your local court, a tenant rights attorney or legal aid.", { size: 9.5, color: muted, gap: 3 });
  y -= 16;
  write("Preview note", { size: 12, font: bold, gap: 6 });
  write(preview ? "This free watermarked preview shows the summary, line table, exhibit index and the first " + Math.min(3, exhibits.length) + " exhibits. The $39 Evidence Packet Pass unlocks every exhibit and the SHA-256 manifest." : "Full pass packet: all " + exhibits.length + " exhibits, the deduction-to-exhibit map and the SHA-256 manifest are included.", { size: 9.5, color: ink, gap: 3 });

  // Page 2: challenge table
  newPage("Deduction challenge table");
  const colX = [M, M + 192, M + 270, M + 330, M + 392];
  function tableHeader() {
    ensure(22);
    page.drawRectangle({ x: M, y: y - 4, width: W - M * 2, height: 18, color: rgb(0.93, 0.95, 0.97) });
    page.drawText("Deduction", { x: colX[0] + 4, y, size: 8, font: bold, color: ink });
    page.drawText("Amount", { x: colX[1] + 4, y, size: 8, font: bold, color: ink });
    page.drawText("Category", { x: colX[2] + 4, y, size: 8, font: bold, color: ink });
    page.drawText("Decision", { x: colX[3] + 4, y, size: 8, font: bold, color: ink });
    page.drawText("Exhibits", { x: colX[4] + 4, y, size: 8, font: bold, color: ink });
    y -= 18;
  }
  tableHeader();
  for (let i = 0; i < mapping.length; i += 1) {
    const row = mapping[i];
    const descLines = wrapText(row.description, font, 8.5, 130);
    const flagText = row.flags.length ? row.flags.join(", ").replace(/_/g, " ") : "none";
    const cellLines = Math.max(descLines.length, wrapText(row.exhibitIds.join(", "), mono, 7.5, 100).length, 1);
    const rowHeight = cellLines * 11 + 14;
    if (y - rowHeight < BOTTOM) { newPage("Deduction challenge table (continued)"); tableHeader(); }
    let ty = y;
    for (const line of descLines) {
      page.drawText(line, { x: colX[0] + 4, y: ty, size: 8.5, font: font, color: ink });
      ty -= 11;
    }
    page.drawText(Engine.money(row.amountCents), { x: colX[1] + 4, y, size: 8.5, font: mono, color: ink });
    page.drawText(row.category.replace(/_/g, " "), { x: colX[2] + 4, y, size: 8.5, font: font, color: ink });
    page.drawText(row.decision === "dispute" ? "DISPUTE" : "accept", { x: colX[3] + 4, y, size: 8.5, font: bold, color: row.decision === "dispute" ? red : ink });
    const exLines = wrapText(row.exhibitIds.join(", "), mono, 7.5, 100);
    let ey = y;
    for (const line of exLines) {
      page.drawText(line, { x: colX[4] + 4, y: ey, size: 7.5, font: mono, color: ink });
      ey -= 10;
    }
    y -= 14;
    if (row.flags.length) {
      const flagLines = wrapText("Flags: " + flagText, font, 7.5, W - M * 2 - 8);
      for (const line of flagLines) {
        ensure(10);
        page.drawText(line, { x: M + 4, y, size: 7.5, font: font, color: accent });
        y -= 10;
      }
    }
    y -= 2;
  }
  if (a.flags.length) {
    y -= 10;
    ensure(24);
    page.drawRectangle({ x: M, y: y - 4, width: W - M * 2, height: 18, color: rgb(1, 0.94, 0.86) });
    page.drawText("Review queue flags", { x: M + 4, y, size: 10, font: bold, color: ink });
    y -= 20;
    for (const flag of a.flags) {
      write("[" + flag.code.replace(/_/g, " ").toUpperCase() + "] " + flag.message, { size: 8.5, color: ink, gap: 2 });
    }
  }

  // Page 3: exhibit index
  newPage("Exhibit index");
  const idxCols = [M, M + 58, M + 128, M + 320, M + 430];
  function indexHeader() {
    ensure(22);
    page.drawRectangle({ x: M, y: y - 4, width: W - M * 2, height: 18, color: rgb(0.93, 0.95, 0.97) });
    for (const [label, x] of [["Exhibit", idxCols[0]], ["Date", idxCols[1]], ["Description", idxCols[2]], ["Source file", idxCols[3]], ["SHA-256", idxCols[4]]]) {
      page.drawText(label, { x: x + 4, y, size: 8, font: bold, color: ink });
    }
    y -= 18;
  }
  indexHeader();
  for (const ex of exhibits) {
    const descLines = wrapText(ex.title, font, 8, 175);
    const srcLines = wrapText(ex.source || "-", font, 7.5, 96);
    const hLines = wrapText((ex.sha256 || "pending").slice(0, 16), mono, 7, 80);
    const lines = Math.max(descLines.length, srcLines.length, hLines.length, 1);
    const h = lines * 10 + 10;
    if (y - h < BOTTOM) { newPage("Exhibit index (continued)"); indexHeader(); }
    page.drawText(ex.id, { x: idxCols[0] + 4, y, size: 8, font: bold, color: ink });
    page.drawText(ex.date || "-", { x: idxCols[1] + 4, y, size: 7.5, font: mono, color: ink });
    let dy = y;
    for (const line of descLines) { page.drawText(line, { x: idxCols[2] + 4, y: dy, size: 7.5, font: font, color: ink }); dy -= 10; }
    let sy = y;
    for (const line of srcLines) { page.drawText(line, { x: idxCols[3] + 4, y: sy, size: 7, font: font, color: ink }); sy -= 10; }
    let hy = y;
    for (const line of hLines) { page.drawText(line, { x: idxCols[4] + 4, y: hy, size: 6.5, font: mono, color: muted }); hy -= 10; }
    y -= h;
  }

  // Exhibit pages
  const shown = preview ? exhibits.slice(0, Math.min(3, exhibits.length)) : exhibits;
  const photoMap = new Map(a.photos.map(p => [p.id, p]));
  const receiptMap = new Map(a.receipts.map(r => [r.id, r]));
  for (const ex of shown) {
    if (ex.kind === "statement") {
      newPage(ex.id + " - " + ex.title);
      write("Source: " + (ex.source || "itemized statement") + "  |  Date: " + (ex.date || "-") + "  |  SHA-256: " + (ex.sha256 || "pending").slice(0, 24) + "…", { size: 8.5, font: mono, color: muted, gap: 8 });
      write("Lines listed by the landlord", { size: 12, font: bold, gap: 6 });
      for (const row of ex.rows) {
        ensure(16);
        page.drawText(row.description.slice(0, 78), { x: M, y, size: 10, font: font, color: ink });
        page.drawText(Engine.money(row.amountCents), { x: W - M - 80, y, size: 10, font: mono, color: ink });
        y -= 16;
      }
      ensure(18);
      y -= 4;
      rule();
      page.drawText("Total listed: " + Engine.money(ex.rows.reduce((sum, row) => sum + row.amountCents, 0)), { x: M, y, size: 11, font: bold, color: ink });
      y -= 22;
      write("Original statement file: " + (ex.source || "-") + ". Kept unchanged; its SHA-256 hash appears in the manifest.", { size: 8.5, color: muted, gap: 4 });
    } else if (ex.kind === "photo") {
      newPage(ex.id + " - " + ex.title);
      const photo = photoMap.get(ex.photoId);
      let bytes = null;
      try {
        if (photo && photo.file) bytes = await imageBytes(photo.file);
        else bytes = await demoPhotoBytes(photo || { room: ex.room, stage: ex.stage, date: ex.date });
      } catch {}
      let img = null;
      if (bytes) {
        try { img = await pdf.embedPng(bytes); } catch { try { img = await pdf.embedJpg(bytes); } catch {} }
      }
      if (img) {
        const maxW = W - M * 2, maxH = 430;
        const scale = Math.min(maxW / img.width, maxH / img.height, 1);
        const dw = img.width * scale, dh = img.height * scale;
        page.drawImage(img, { x: M + (maxW - dw) / 2, y: y - dh, width: dw, height: dh });
        y -= dh + 16;
      } else {
        write("Image preview unavailable for this format in the packet builder. The original file is listed in the manifest.", { size: 10, color: muted });
      }
      write("Exhibit " + ex.id + ": " + ex.title + " | Date: " + (ex.date || "-") + " | Source: " + (ex.source || "-") + " | SHA-256: " + (ex.sha256 || "pending").slice(0, 32) + "…", { size: 8.5, font: mono, color: muted, gap: 4 });
    } else if (ex.kind === "receipt") {
      newPage(ex.id + " - " + ex.title);
      const receipt = receiptMap.get(ex.receiptId);
      write("Source: " + (ex.source || "-") + "  |  Date: " + (ex.date || "-") + "  |  Amount: " + Engine.money(ex.amountCents || 0) + "  |  SHA-256: " + (ex.sha256 || "pending").slice(0, 32) + "…", { size: 8.5, font: mono, color: muted, gap: 8 });
      if (receipt && receipt.file) {
        try {
          const bytes = await receipt.file.arrayBuffer();
          const isPdf = /pdf/i.test(receipt.file.type || receipt.file.name);
          if (isPdf) {
            const src = await PDFDocument.load(bytes);
            const pages = await pdf.copyPages(src, src.getPageIndices());
            for (const p of pages) {
              pdf.addPage(p);
              if (preview) p.drawText("PREVIEW", { x: 110, y: 290, size: 92, font: bold, color: rgb(0.93, 0.86, 0.85), rotate: { type: "degrees", angle: 38 }, opacity: 0.55 });
            }
            page = pdf.getPage(pdf.getPageCount() - 1);
            y = BOTTOM;
            continue;
          }
          const imgBytes = await imageBytes(receipt.file);
          let img = null;
          if (imgBytes) { try { img = await pdf.embedPng(imgBytes); } catch { try { img = await pdf.embedJpg(imgBytes); } catch {} } }
          if (img) {
            const maxW = W - M * 2, maxH = 460;
            const scale = Math.min(maxW / img.width, maxH / img.height, 1);
            page.drawImage(img, { x: M + (maxW - img.width * scale) / 2, y: y - img.height * scale, width: img.width * scale, height: img.height * scale });
            y -= img.height * scale + 16;
          }
        } catch {
          write("The original receipt file could not be embedded automatically; its name and hash stay in the exhibit index and manifest.", { size: 9.5, color: muted });
        }
      } else {
        write("Receipt or invoice details: " + (ex.title || "receipt") + ". Amount recorded: " + Engine.money(ex.amountCents || 0) + ". Source file: " + (ex.source || "-") + ".", { size: 10, color: ink, gap: 5 });
      }
    } else if (ex.kind === "payment") {
      newPage(ex.id + " - " + ex.title);
      write("Source: " + (ex.source || "-") + "  |  Date: " + (ex.date || "-") + "  |  Amount: " + Engine.money(ex.amountCents || 0) + "  |  SHA-256: " + (ex.sha256 || "pending").slice(0, 32) + "…", { size: 8.5, font: mono, color: muted, gap: 8 });
      write("Payment record: " + (ex.title || "payment") + " dated " + (ex.date || "-") + " for " + Engine.money(ex.amountCents || 0) + ". Reference: " + (ex.source || "-") + ".", { size: 10, color: ink, gap: 5 });
    }
  }
  if (preview && exhibits.length > shown.length) {
    newPage("Preview stops here");
    write("The free preview includes " + shown.length + " of " + exhibits.length + " exhibits. The $39 Evidence Packet Pass unlocks every exhibit, the full exhibit index pages and the SHA-256 manifest.", { size: 12, font: bold, gap: 8 });
    write("Open https://depositpacket.heldandtold.com/ and choose Get the $39 pass. After checkout, Stripe shows the access code on its confirmation page.", { size: 10, gap: 5 });
  }
  if (!preview) {
    newPage("SHA-256 source file manifest");
    write("Every original file you loaded is listed below. Keep the originals unchanged.", { size: 10, color: ink, gap: 8 });
    const manifest = [
      ["Statement", state.data.statementFileName || "itemized statement", state.data.statementSha256 || "not computed"],
      ...a.photos.map(p => ["Photo", p.name, p.sha256 || "not computed"]),
      ...a.receipts.map(r => ["Receipt", r.name, r.sha256 || "not computed"]),
      ...a.payments.map(p => ["Payment", (p.reference || p.method || p.date || "payment"), p.sha256 || "not computed"])
    ];
    for (const [kind, name, hash] of manifest) {
      ensure(30);
      page.drawText(kind.toUpperCase(), { x: M, y, size: 8, font: bold, color: accent });
      page.drawText(String(name).slice(0, 70), { x: M + 62, y, size: 8.5, font: font, color: ink });
      const hashLines = wrapText(hash, mono, 7, W - M * 2);
      let hy = y - 12;
      for (const line of hashLines) {
        page.drawText(line, { x: M, y: hy, size: 7, font: mono, color: muted });
        hy -= 9;
      }
      y = hy - 8;
    }
    y -= 12;
    rule();
    write("Packet generated locally in the browser on " + new Date().toISOString().slice(0, 10) + " by Deposit Packet. No file was uploaded. This packet is a formatting and organization tool, not legal advice.", { size: 8.5, color: muted, gap: 3 });
  }
  return await pdf.save();
}

async function downloadPacket(preview) {
  const status = $("export-status");
  if (!preview && !state.unlocked) {
    status.textContent = "The full packet needs the $39 Evidence Packet Pass. Preview the watermarked PDF free or unlock with your access code.";
    $("pass-box").scrollIntoView({ behavior: "smooth", block: "center" });
    $("pass-input").focus({ preventScroll: true });
    return;
  }
  status.textContent = preview ? "Building watermarked preview PDF in your browser…" : "Building the full PDF packet in your browser…";
  try {
    const bytes = await buildPacketPdf(preview);
    const filename = preview ? "deposit-packet-preview.pdf" : "deposit-packet-full.pdf";
    triggerDownload(filename, new Blob([bytes], { type: "application/pdf" }));
    status.textContent = preview ? "Preview PDF downloaded. It carries a watermark and stops after 3 exhibits." : "Full PDF packet downloaded with all exhibits and the SHA-256 manifest.";
    track("packet_exported", { preview: Boolean(preview), exhibit_count: state.analysis ? Engine.buildExhibits(state.data, state.analysis).length : 0 });
  } catch (err) {
    status.textContent = "Could not build the PDF in this browser. Try a current Chrome, Edge, Firefox or Safari.";
  }
}

function downloadCsv() {
  if (!state.analysis) computeAnalysis();
  const exhibits = Engine.buildExhibits(state.data, state.analysis);
  const mapping = Engine.mapDeductionsToExhibits(state.analysis, exhibits);
  const lines = ["Deduction,Amount,Category,Decision,Exhibits,Flags"];
  for (const row of mapping) {
    lines.push([row.description, (row.amountCents / 100).toFixed(2), row.category, row.decision, row.exhibitIds.join(" "), row.flags.join(" ")].map(v => '"' + String(v || "").replace(/"/g, '""') + '"').join(","));
  }
  triggerDownload("deposit-packet-reconciled.csv", new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8" }));
  track("packet_exported", { preview: true, format: "csv", exhibit_count: exhibits.length });
}

async function attemptUnlock() {
  const input = $("pass-input");
  const msg = $("pass-message");
  const code = (input.value || "").trim().toUpperCase();
  if (!code) {
    msg.textContent = "Enter the access code shown after checkout.";
    msg.className = "pass-msg error";
    return;
  }
  const hash = await sha256Hex(code);
  const expected = state.product && state.product.pass_code_sha256;
  if (expected && hash === expected) {
    state.unlocked = true;
    try { localStorage.setItem(PASS_KEY, hash); } catch {}
    msg.textContent = "Pass unlocked on this browser. The full packet and manifest are ready.";
    msg.className = "pass-msg";
    renderPassState();
    track("pass_unlocked", { value: 39 });
  } else {
    state.unlocked = false;
    msg.textContent = "That code does not match. Check the confirmation page from Stripe and try again.";
    msg.className = "pass-msg error";
    renderPassState();
  }
}

function setupEvidenceEvents() {
  $("photo-list").addEventListener("change", onEvidenceFieldChange);
  $("receipt-list").addEventListener("change", onEvidenceFieldChange);
  $("payment-list").addEventListener("change", onEvidenceFieldChange);
  function bindRemoval(host) {
    host.addEventListener("click", event => {
      const btn = event.target.closest("[data-remove]");
      if (!btn) return;
      removeEvidence(btn.dataset.remove, Number(btn.dataset.index));
    });
  }
  bindRemoval($("photo-list"));
  bindRemoval($("receipt-list"));
  bindRemoval($("payment-list"));
  $("deduction-tbody").addEventListener("change", onDeductionFieldChange);
  $("btn-add-photo").addEventListener("click", addManualPhoto);
  $("btn-add-receipt").addEventListener("click", addManualReceipt);
  $("btn-add-payment").addEventListener("click", addManualPayment);
}

function setupDropzones() {
  function wire(input, handler) {
    input.addEventListener("change", event => {
      const files = event.target.files;
      if (input.id === "statement-file" || input.id === "payments-file") handler(files && files[0]);
      else handler(files);
      input.value = "";
    });
    const label = input.closest(".file-drop");
    if (!label) return;
    ["dragenter", "dragover"].forEach(type => label.addEventListener(type, event => { event.preventDefault(); label.style.borderColor = "#1558d6"; }));
    ["dragleave", "drop"].forEach(type => label.addEventListener(type, event => { event.preventDefault(); label.style.borderColor = ""; }));
    label.addEventListener("drop", event => {
      const files = event.dataTransfer && event.dataTransfer.files;
      if (!files || !files.length) return;
      if (input.id === "statement-file" || input.id === "payments-file") handler(files[0]);
      else handler(files);
    });
  }
  wire($("statement-file"), handleStatementFile);
  wire($("photo-files"), handlePhotoFiles);
  wire($("receipt-files"), handleReceiptFiles);
  wire($("payments-file"), handlePaymentsFile);
}

function setupUiEvents() {
  ["state-select", "move-out-date", "statement-date", "tenancy-start", "deposit-amount"].forEach(id => {
    $(id).addEventListener("change", onCaseChange);
  });
  $("btn-load-sample").addEventListener("click", () => {
    state.reviewResolvedTracked = false;
    loadDemo();
  });
  $("btn-edit-statement").addEventListener("click", applyEditedStatement);
  $("btn-preview-packet").addEventListener("click", () => downloadPacket(true));
  $("btn-download-packet").addEventListener("click", () => downloadPacket(false));
  $("btn-download-csv").addEventListener("click", downloadCsv);
  $("btn-unlock").addEventListener("click", attemptUnlock);
  $("pass-input").addEventListener("keydown", event => { if (event.key === "Enter") attemptUnlock(); });
  document.querySelectorAll(".js-checkout").forEach(link => {
    link.addEventListener("click", () => {
      track("checkout_clicked", { value: 39, currency: "USD", product: "evidence_packet_pass" });
    });
  });
  window.addEventListener("scroll", () => {
    if (state.pricingTracked) return;
    const pricing = $("pricing");
    if (pricing && pricing.getBoundingClientRect().top < window.innerHeight * 0.85) {
      state.pricingTracked = true;
      track("pricing_view", { value: 39, currency: "USD" });
    }
  }, { passive: true });
  setupDropzones();
  setupEvidenceEvents();
}

async function init() {
  applyAttribution();
  setupUiEvents();
  try {
    const [productRes, statesRes] = await Promise.all([
      fetch("./data/product.json", { cache: "no-store" }),
      fetch("./data/state-rules.json", { cache: "no-store" })
    ]);
    state.product = await productRes.json();
    state.statesData = await statesRes.json();
  } catch {
    state.product = { pass_code_sha256: "", checkout_url: "" };
    state.statesData = { checked_on: "2026-12-22", states: [{ name: "California", postal: "CA", cap: "1 month", deadline: "21 days", deadline_days: 21, deadline_kind: "calendar", penalty: "Bad faith: up to twice the deposit", penalty_multiplier: 2, interest: "-", statute: "Cal. Civ. Code § 1950.5", small_claims: "Check local court" }], source_note: "" };
  }
  try {
    const savedHash = localStorage.getItem(PASS_KEY);
    state.unlocked = Boolean(state.product && state.product.pass_code_sha256 && savedHash === state.product.pass_code_sha256);
  } catch {}
  state.data = Engine.demoCase();
  renderStateSelect();
  loadDemo();
  refreshCheckoutLinks();
  track("dp_landing", { has_gclid: Boolean(state.touchParams.gclid) });
  if (state.unlocked) {
    renderPassState();
    $("pass-message").textContent = "Pass active on this browser. Export the full packet below.";
  }
}

init();

window.__dpTest = {
  state,
  buildPacketPdf,
  attemptUnlock
};
