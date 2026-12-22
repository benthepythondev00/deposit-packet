(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.DepositPacketEngine = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const CATEGORIES = {
    normal_wear: "Normal wear and tear",
    damage: "Tenant damage",
    cleaning: "Cleaning",
    unpaid_rent: "Unpaid rent",
    undocumented: "Undocumented"
  };

  const DECISIONS = { accept: "Accept", dispute: "Dispute" };

  function pad2(n) {
    return String(n).padStart(2, "0");
  }

  function parseCents(value) {
    if (typeof value === "number" && Number.isFinite(value)) return Math.round(value);
    let raw = String(value == null ? "" : value).trim();
    if (!raw) return 0;
    const negative = /^\(.*\)$/.test(raw) || raw.startsWith("-");
    raw = raw.replace(/[^0-9.,]/g, "");
    if (!raw) return 0;
    if (raw.includes(",") && raw.includes(".")) {
      raw = raw.lastIndexOf(",") > raw.lastIndexOf(".")
        ? raw.replace(/\./g, "").replace(",", ".")
        : raw.replace(/,/g, "");
    } else if (raw.includes(",")) {
      const parts = raw.split(",");
      raw = parts.length === 2 && parts[1].length === 2 ? parts.join(".") : raw.replace(/,/g, "");
    }
    const num = Number.parseFloat(raw);
    if (!Number.isFinite(num)) return 0;
    return Math.round((negative ? -num : num) * 100);
  }

  function money(cents) {
    return "$" + (Math.abs(cents || 0) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function parseDateUtc(value) {
    const s = String(value || "").trim();
    const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86400000;
    const m2 = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (m2) return Date.UTC(Number(m2[3]), Number(m2[1]) - 1, Number(m2[2])) / 86400000;
    return null;
  }

  function daysBetween(start, end) {
    const a = parseDateUtc(start);
    const b = parseDateUtc(end);
    if (a == null || b == null) return null;
    return b - a;
  }

  function businessDaysBetween(start, end) {
    const a = parseDateUtc(start);
    const b = parseDateUtc(end);
    if (a == null || b == null || b < a) return null;
    let count = 0;
    for (let day = a; day < b; day += 1) {
      const dow = new Date(day * 86400000).getUTCDay();
      if (dow !== 0 && dow !== 6) count += 1;
    }
    return count;
  }

  function detectDelimiter(line) {
    const tabs = (line.match(/\t/g) || []).length;
    const pipes = (line.match(/\|/g) || []).length;
    const commas = (line.match(/,/g) || []).length;
    if (tabs >= commas && tabs >= pipes && tabs > 0) return "\t";
    if (pipes > commas && pipes > 0) return "|";
    return ",";
  }

  function splitCsvLine(line, sep) {
    const out = [];
    let field = "";
    let quote = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (quote) {
        if (ch === '"' && line[i + 1] === '"') {
          field += '"';
          i += 1;
        } else if (ch === '"') {
          quote = false;
        } else {
          field += ch;
        }
      } else if (ch === '"') {
        quote = true;
      } else if (ch === sep) {
        out.push(field.trim());
        field = "";
      } else {
        field += ch;
      }
    }
    out.push(field.trim());
    return out;
  }

  function parseStatement(text) {
    const lines = String(text || "").replace(/^\uFEFF/, "").split(/\r?\n/);
    const rows = [];
    for (const line of lines) {
      const clean = line.trim();
      if (!clean) continue;
      if (/^(item|description|deduction|line|total|amount)\b/i.test(clean) && !/\d/.test(clean.replace(/[^0-9]/g, ""))) continue;
      const sep = detectDelimiter(clean);
      let cells = sep === "," ? splitCsvLine(clean, sep) : clean.split(sep).map(c => c.trim()).filter(Boolean);
      if (cells.length < 2) {
        const m = clean.match(/^(.*?)[\s:–—-]+\$?\(?([0-9][0-9,]*\.?[0-9]{0,2})\)?$/);
        if (!m) continue;
        cells = [m[1].trim(), m[2]];
      }
      let amountCell = cells[cells.length - 1];
      let description = cells.slice(0, -1).join(" ").trim();
      if (!/\d/.test(amountCell) && cells.length >= 3) {
        amountCell = cells[1];
        description = [cells[0], cells.slice(2).join(" ")].join(" ").trim();
      }
      if (!description || /^total\b/i.test(description)) continue;
      const amountCents = parseCents(amountCell);
      if (!amountCents) continue;
      rows.push({ description, amountCents });
    }
    return rows;
  }

  function parsePayments(text) {
    const rows = [];
    for (const line of String(text || "").replace(/^\uFEFF/, "").split(/\r?\n/)) {
      const clean = line.trim();
      if (!clean || /^(date|paid|payment|type)\b/i.test(clean)) continue;
      const sep = detectDelimiter(clean);
      const cells = (sep === "," ? splitCsvLine(clean, sep) : clean.split(sep).map(c => c.trim()).filter(Boolean));
      if (cells.length < 2) continue;
      const dateCell = cells.find(c => /^\d{4}-\d{2}-\d{2}$/.test(c) || /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(c));
      const amountCell = cells.find(c => /[\d]/.test(c) && c !== dateCell && /\$|\d+\.\d{2}/.test(c)) || cells[cells.length - 1];
      if (!dateCell) continue;
      const rest = cells.filter(c => c !== dateCell && c !== amountCell);
      const typeText = rest.join(" ").toLowerCase();
      const type = /deposit/.test(typeText) ? "deposit" : /rent/.test(typeText) ? "rent" : (rest[0] || "payment").toLowerCase();
      const amountCents = parseCents(amountCell);
      if (!amountCents) continue;
      rows.push({ date: dateCell, type, amountCents, method: rest[1] || "", reference: rest.slice(2).join(" ") || rest[0] || "" });
    }
    return rows;
  }

  function stateFor(codeOrName, states) {
    const list = Array.isArray(states) ? states : [];
    const wanted = String(codeOrName || "").trim().toLowerCase();
    return list.find(s => String(s.postal || "").toLowerCase() === wanted || String(s.name || "").toLowerCase() === wanted) || null;
  }

  function tokenize(text) {
    return String(text || "").toLowerCase().replace(/\.[a-z0-9]{2,5}$/i, "").split(/[^a-z0-9]+/).filter(t => t.length >= 3);
  }

  function classifyDeduction(description, context) {
    const d = String(description || "").toLowerCase();
    const months = Number(context && context.tenancyMonths) || 0;
    if (/unpaid rent|past due rent|rent arrears|missing rent|unpaid balance/.test(d)) {
      return { category: "unpaid_rent", reason: "Matches unpaid-rent wording; compare against your payment records." };
    }
    if (/normal wear|wear and tear|faded|worn|minor scuff|nail hole|tiny hole/.test(d)) {
      return { category: "normal_wear", reason: "Wording sounds like ordinary use rather than tenant damage." };
    }
    if (/carpet replacement|replace carpet|new carpet/.test(d) && months >= 24) {
      return { category: "normal_wear", reason: "Carpet replacement after " + months + " months may be ordinary wear; ask for age and useful-life records." };
    }
    if (/(repaint|painting)/.test(d) && months >= 36) {
      return { category: "normal_wear", reason: "Repainting after " + months + " months may be ordinary wear." };
    }
    if (/clean|mop|sweep|vacuum|trash|trash out|janitor/.test(d)) {
      return { category: "cleaning", reason: "Classified as a cleaning charge; match it to an invoice or move-out photos." };
    }
    if (/carpet|replace|repair|damage|burn|stain|broken|hole|scratch|pet|repaint|paint/.test(d)) {
      return { category: "damage", reason: "Classified as a repair or damage charge; ask for receipts and photos." };
    }
    return { category: "damage", reason: "No clear category matched; review the line and its proof." };
  }

  function matchReceipts(row, receipts) {
    const dTokens = Array.from(new Set(tokenize(row.description + " " + (row.room || ""))));
    const hits = [];
    for (const receipt of receipts || []) {
      let score = 0;
      if (receipt.amountCents && row.amountCents && receipt.amountCents === row.amountCents) score += 2;
      const rTokens = Array.from(new Set(tokenize(receipt.name + " " + (receipt.description || "") + " " + (receipt.room || ""))));
      const shared = dTokens.filter(t => rTokens.includes(t) && !["fee", "charge", "invoice", "receipt", "room", "area"].includes(t));
      score += shared.length;
      if (score >= 2) hits.push(receipt);
    }
    return hits;
  }

  function roomsFor(text, rooms) {
    const d = String(text || "").toLowerCase();
    return rooms.filter(room => d.includes(room.toLowerCase()));
  }

  function demoCase() {
    return {
      state: "CA",
      moveOutDate: "2026-11-15",
      statementDate: "2026-12-10",
      tenancyStartDate: "2024-05-15",
      depositAmountCents: 120000,
      statementFileName: "itemized-deductions.txt",
      statementText: "Bedroom carpet replacement\t650.00\nKitchen and living area cleaning fee\t300.00\nLiving room repaint after scuffs\t425.00",
      photos: [
        { id: "p1", name: "2024-06-01_living-room-move-in.jpg", room: "Living room", stage: "move-in", date: "2024-06-01", size: 184320, type: "image/jpeg", isSample: true, color: "#d9e6f2" },
        { id: "p2", name: "2026-11-14_living-room-move-out.jpg", room: "Living room", stage: "move-out", date: "2026-11-14", size: 196608, type: "image/jpeg", isSample: true, color: "#f2e3d5" },
        { id: "p3", name: "2024-06-01_kitchen-move-in.jpg", room: "Kitchen", stage: "move-in", date: "2024-06-01", size: 142336, type: "image/jpeg", isSample: true, color: "#dbe9dd" },
        { id: "p4", name: "2026-11-14_kitchen-move-out.jpg", room: "Kitchen", stage: "move-out", date: "2026-11-14", size: 151552, type: "image/jpeg", isSample: true, color: "#efe6d0" },
        { id: "p5", name: "2026-11-14_bedroom-move-out.jpg", room: "Bedroom", stage: "move-out", date: "2026-11-14", size: 173056, type: "image/jpeg", isSample: true, color: "#e9dfea" }
      ],
      receipts: [
        { id: "r1", name: "invoice-cleaning-300.pdf", description: "Kitchen and living area cleaning invoice", amountCents: 30000, date: "2026-11-28", size: 48200, type: "application/pdf", isSample: true }
      ],
      payments: [
        { date: "2024-05-15", type: "deposit", amountCents: 120000, method: "Bank transfer", reference: "Security deposit", isSample: true },
        { date: "2026-11-01", type: "rent", amountCents: 180000, method: "ACH", reference: "November rent", isSample: true }
      ]
    };
  }

  function analyze(input, states) {
    const data = input || {};
    const state = stateFor(data.state, states) || stateFor("CA", states) || {
      name: "California", postal: "CA", deadline: "21 days", deadline_days: 21, deadline_kind: "calendar",
      penalty: "Bad faith: up to twice the deposit + actual damages", penalty_multiplier: 2, cap: "1 month", interest: "-", statute: "Cal. Civ. Code § 1950.5"
    };
    const photos = (data.photos || []).map((p, i) => ({ id: p.id || "p" + (i + 1), ...p }));
    const receipts = (data.receipts || []).map((r, i) => ({ id: r.id || "r" + (i + 1), ...r }));
    const payments = (data.payments || []).map((p, i) => ({ id: p.id || "pay" + (i + 1), ...p }));
    const rooms = Array.from(new Set(photos.map(p => p.room).filter(Boolean)));
    const tenancyDays = daysBetween(data.tenancyStartDate, data.moveOutDate);
    const tenancyMonths = tenancyDays == null ? 0 : Math.max(0, Math.round(tenancyDays / 30.4375));
    const rawRows = Array.isArray(data.deductions) && data.deductions.length
      ? data.deductions.map(d => ({ ...d }))
      : parseStatement(data.statementText);
    const rows = [];
    const flags = [];
    const seenFlags = new Set();
    function addFlag(code, message, extra) {
      const key = code + "|" + (extra && extra.rowId ? extra.rowId : "") + "|" + (extra && extra.room ? extra.room : "");
      if (seenFlags.has(key)) return;
      seenFlags.add(key);
      flags.push({ code, message, severity: (extra && extra.severity) || "info", ...(extra || {}) });
    }

    const daysAfter = daysBetween(data.moveOutDate, data.statementDate);
    const deadlineDays = state.deadline_days == null ? null : Number(state.deadline_days);
    const business = String(state.deadline_kind || "").toLowerCase() === "business";
    const measuredDays = deadlineDays == null ? null : business ? businessDaysBetween(data.moveOutDate, data.statementDate) : daysAfter;
    const late = deadlineDays != null && measuredDays != null && measuredDays > deadlineDays;
    const daysLate = late ? measuredDays - deadlineDays : 0;
    if (deadlineDays == null) {
      addFlag("no_statutory_deadline", state.name + " has no fixed statutory return deadline in the compiled table; check the statute for the current rule.");
    } else if (late) {
      addFlag("late_itemized_statement", "Statement dated " + daysAfter + " calendar days after move-out; the compiled " + state.name + " deadline is " + deadlineDays + (business ? " business" : " calendar") + " days (" + daysLate + " days late).", { severity: "high" });
    }

    const roomGaps = {};
    for (const room of rooms) {
      const roomPhotos = photos.filter(p => p.room === room);
      const hasIn = roomPhotos.some(p => p.stage === "move-in");
      const hasOut = roomPhotos.some(p => p.stage === "move-out");
      roomGaps[room] = { hasIn, hasOut };
      if (!hasIn && hasOut) addFlag("missing_move_in_photo", "No move-in photo for " + room + "; only move-out photos were added.", { room, severity: "medium" });
      if (hasIn && !hasOut) addFlag("missing_move_out_photo", "No move-out photo for " + room + "; only move-in photos were added.", { room, severity: "medium" });
    }

    for (let index = 0; index < rawRows.length; index += 1) {
      const base = rawRows[index];
      const amountCents = typeof base.amountCents === "number" ? base.amountCents : parseCents(base.amount);
      if (!amountCents || amountCents <= 0) continue;
      const description = String(base.description || base.item || "Deduction line").trim();
      const roomMatches = roomsFor(description, rooms);
      const rowRooms = roomMatches.length ? roomMatches : roomsFor([base.room || "", receipts.map(r => r.room || "").join(" ")].join(" "), rooms);
      const suggestion = classifyDeduction(description, { tenancyMonths });
      const category = base.category && CATEGORIES[base.category] ? base.category : suggestion.category;
      const matchedReceipts = base.receiptIds
        ? receipts.filter(r => base.receiptIds.includes(r.id))
        : matchReceipts({ description, amountCents, room: rowRooms.join(" ") }, receipts);
      const matchedPhotos = roomMatches.length
        ? photos.filter(p => roomMatches.includes(p.room))
        : photos.filter(p => rowRooms.includes(p.room));
      const row = {
        id: base.id || "d" + (index + 1),
        description,
        amountCents,
        category,
        suggestedCategory: suggestion.category,
        categoryReason: suggestion.reason,
        decision: base.decision === "accept" || base.decision === "dispute" ? base.decision : null,
        room: rowRooms.join(", "),
        matchedReceiptIds: matchedReceipts.map(r => r.id),
        matchedPhotoIds: matchedPhotos.map(p => p.id),
        flags: []
      };
      if (!matchedReceipts.length && category !== "unpaid_rent" && amountCents >= 5000) {
        row.flags.push({ code: "missing_receipt", message: "No invoice or receipt is linked to this deduction." });
        addFlag("missing_receipt", "No invoice or receipt is linked to \"" + description + "\" (" + money(amountCents) + ").", { rowId: row.id, severity: "medium" });
      }
      if (category === "normal_wear") {
        row.flags.push({ code: "possible_normal_wear", message: suggestion.reason });
        addFlag("possible_normal_wear", "Possible normal wear: \"" + description + "\" (" + money(amountCents) + "). Ask for the item's age, useful life and receipts.", { rowId: row.id, severity: "medium" });
      }
      for (const room of rowRooms) {
        if (roomGaps[room] && !roomGaps[room].hasIn && roomGaps[room].hasOut) {
          row.flags.push({ code: "missing_move_in_photo", message: "No move-in photo for " + room + "." });
          addFlag("missing_move_in_photo", "No move-in photo for " + room + " for \"" + description + "\".", { rowId: row.id, room, severity: "medium" });
        }
      }
      const duplicate = rows.find(prev => prev.amountCents === amountCents && tokenize(prev.description).join(" ") === tokenize(description).join(" "));
      if (duplicate) {
        row.flags.push({ code: "duplicate_deduction", message: "Possible duplicate of an earlier deduction line." });
        addFlag("duplicate_deduction", "Possible duplicate deduction: \"" + description + "\" (" + money(amountCents) + ").", { rowId: row.id, severity: "medium" });
      }
      const hasProof = matchedReceipts.length > 0 && !(rowRooms.length && rowRooms.some(room => roomGaps[room] && !roomGaps[room].hasIn && roomGaps[room].hasOut));
      if (!row.decision) {
        if (category === "normal_wear" || category === "undocumented" || (!matchedReceipts.length && category !== "unpaid_rent" && amountCents >= 5000)) row.decision = "dispute";
        else if (category === "damage" && !hasProof) row.decision = "dispute";
        else row.decision = "accept";
      }
      rows.push(row);
    }

    const depositTotal = payments.filter(p => p.type === "deposit").reduce((a, p) => a + p.amountCents, 0);
    if (data.depositAmountCents && depositTotal > 0 && depositTotal < data.depositAmountCents) {
      addFlag("partial_deposit_payment", "Payment records show " + money(depositTotal) + " paid toward a " + money(data.depositAmountCents) + " deposit.", { severity: "medium" });
    }
    const seenPayments = new Set();
    for (const payment of payments) {
      const key = payment.date + "|" + payment.type + "|" + payment.amountCents;
      if (seenPayments.has(key)) addFlag("duplicate_payment", "Two payment records match on " + payment.date + " for " + money(payment.amountCents) + ".", { severity: "low" });
      seenPayments.add(key);
    }
    const linkedReceipts = new Set(rows.flatMap(r => r.matchedReceiptIds));
    for (const receipt of receipts) {
      if (!linkedReceipts.has(receipt.id)) {
        addFlag("unlinked_receipt", "Receipt \"" + receipt.name + "\" is not linked to a deduction line; kept as a tenant exhibit.", { severity: "low" });
      }
    }
    const lateImpact = late;
    const totalDeductionsCents = rows.reduce((a, r) => a + r.amountCents, 0);
    const disputedCents = rows.filter(r => r.decision === "dispute").reduce((a, r) => a + r.amountCents, 0);
    const acceptedCents = rows.filter(r => r.decision === "accept").reduce((a, r) => a + r.amountCents, 0);
    const missingProofCount = rows.filter(r => r.flags.some(f => f.code === "missing_receipt")).length;
    const disputedCount = rows.filter(r => r.decision === "dispute").length;
    const penaltyMultiplier = Number(state.penalty_multiplier) || 1;
    const statutoryPenaltyMaxCents = penaltyMultiplier > 1 && disputedCents > 0 ? Math.round(disputedCents * penaltyMultiplier) : 0;
    return {
      state,
      rows,
      flags,
      photos,
      receipts,
      payments,
      deadline: {
        daysAfterMoveOut: daysAfter,
        deadlineDays,
        deadlineKind: state.deadline_kind || (business ? "business" : "calendar"),
        late,
        daysLate,
        deadlineText: state.deadline,
        statute: state.statute
      },
      summary: {
        deductionCount: rows.length,
        totalDeductionsCents,
        disputedCents,
        acceptedCents,
        disputedCount,
        acceptedCount: rows.length - disputedCount,
        missingProofCount,
        depositTotalCents: depositTotal,
        statutoryPenaltyMaxCents,
        statutoryPenaltyMultiplier: penaltyMultiplier,
        lateStatement: lateImpact,
        tenancyMonths
      }
    };
  }

  function buildExhibits(data, analysis) {
    const exhibits = [];
    let seq = 1;
    const nextId = () => "EX-" + String(seq++).padStart(3, "0");
    exhibits.push({
      id: nextId(),
      kind: "statement",
      date: data.statementDate || "",
      title: "Landlord itemized deduction statement",
      source: data.statementFileName || "itemized-statement.txt",
      sha256: data.statementSha256 || "",
      rows: analysis.rows.map(r => ({ description: r.description, amountCents: r.amountCents }))
    });
    const photos = [...analysis.photos].sort((a, b) => String(a.room).localeCompare(String(b.room)) || (a.stage === "move-in" ? -1 : 1));
    for (const photo of photos) {
      exhibits.push({
        id: nextId(),
        kind: "photo",
        room: photo.room || "",
        stage: photo.stage || "",
        date: photo.date || "",
        title: (photo.stage === "move-in" ? "Move-in photo" : "Move-out photo") + (photo.room ? ": " + photo.room : ""),
        source: photo.name || "",
        sha256: photo.sha256 || "",
        photoId: photo.id
      });
    }
    for (const receipt of analysis.receipts) {
      exhibits.push({
        id: nextId(),
        kind: "receipt",
        date: receipt.date || "",
        title: receipt.description || "Repair or cleaning receipt",
        source: receipt.name || "",
        amountCents: receipt.amountCents || 0,
        sha256: receipt.sha256 || "",
        receiptId: receipt.id
      });
    }
    for (const payment of analysis.payments) {
      exhibits.push({
        id: nextId(),
        kind: "payment",
        date: payment.date || "",
        title: (payment.type === "deposit" ? "Security deposit payment" : payment.type === "rent" ? "Rent payment" : "Payment record") + (payment.method ? ": " + payment.method : ""),
        source: payment.reference || payment.date || "",
        amountCents: payment.amountCents || 0,
        sha256: payment.sha256 || ""
      });
    }
    return exhibits;
  }

  function mapDeductionsToExhibits(analysis, exhibits) {
    const photoBySource = new Map(exhibits.filter(e => e.kind === "photo").map(e => [e.photoId, e.id]));
    const receiptBySource = new Map(exhibits.filter(e => e.kind === "receipt").map(e => [e.receiptId, e.id]));
    return analysis.rows.map(row => ({
      rowId: row.id,
      description: row.description,
      amountCents: row.amountCents,
      category: row.category,
      decision: row.decision,
      exhibitIds: ["EX-001", ...row.matchedPhotoIds.map(id => photoBySource.get(id)).filter(Boolean), ...row.matchedReceiptIds.map(id => receiptBySource.get(id)).filter(Boolean)],
      flags: row.flags.map(f => f.code)
    }));
  }

  return {
    CATEGORIES,
    DECISIONS,
    parseCents,
    money,
    parseDateUtc,
    daysBetween,
    businessDaysBetween,
    parseStatement,
    parsePayments,
    classifyDeduction,
    demoCase,
    analyze,
    buildExhibits,
    mapDeductionsToExhibits,
    stateFor
  };
});
