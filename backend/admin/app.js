// Xtreme Dispatch: office dashboard for the Xtreme-Cleaning Partner API.
// Plain ES modules, no build step. Every action goes through the admin API, which
// enforces the admin role on the server.

import { applyIcons, icon } from "./icons.js";

const $ = (sel) => document.querySelector(sel);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const aed = (n) => (n == null ? "To quote" : `AED ${Number(n).toLocaleString("en-US")}`);
const when = (iso) =>
  new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Dubai" }).format(new Date(iso));
const PAY_STATUS = { captured: "Paid", pending: "Pending", failed: "Failed", cancelled: "Cancelled", refunded: "Refunded", partially_refunded: "Part refunded", authorized: "Authorised", requires_action: "Needs action", unpaid: "Unpaid", paid: "Paid", deposit_paid: "Deposit paid" };
const PAY_METHOD = { card: "Card", cash: "Cash", apple_pay: "Apple Pay", google_pay: "Google Pay", wallet: "Wallet", bank_transfer: "Bank transfer" };
const payStatus = (s) => PAY_STATUS[s] ?? String(s ?? "").replace(/_/g, " ");
const payMethod = (m) => PAY_METHOD[m] ?? String(m ?? "").replace(/_/g, " ");
const LABEL = { requested: "Requested", confirmed: "Confirmed", assigned: "Assigned", en_route: "On the way", arrived: "Arrived", in_progress: "In progress", completed: "Completed", cancelled: "Cancelled" };
const STAFF_LABEL = { off_duty: "Off duty", available: "Available", en_route: "On the way", on_job: "On a job", on_break: "On break" };
const STAFF_COLOR = { available: "#1E9E5A", en_route: "#B98F35", on_job: "#2F6FDE", on_break: "#C77C02", off_duty: "#8A8172" };

// ------------------------------------------------------------------ session & API

let session = JSON.parse(sessionStorage.getItem("xtreme.admin") || "null");
const saveSession = (s) => {
  session = s;
  if (s) sessionStorage.setItem("xtreme.admin", JSON.stringify(s));
  else sessionStorage.removeItem("xtreme.admin");
};

let refreshing = null;
async function refresh() {
  refreshing ??= fetch("/v1/auth/refresh", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ refreshToken: session.refreshToken }) })
    .then(async (r) => {
      if (!r.ok) throw new Error("expired");
      saveSession({ ...session, ...(await r.json()) });
    })
    .finally(() => (refreshing = null));
  return refreshing;
}

async function api(path, { method, body } = {}, retry = true) {
  const res = await fetch(`/v1${path}`, {
    method: method ?? (body ? "POST" : "GET"),
    headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(session ? { Authorization: `Bearer ${session.accessToken}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401 && retry && session) {
    try {
      await refresh();
      return api(path, { method, body }, false);
    } catch {
      logout();
      throw new Error("Session expired");
    }
  }
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error?.message ?? `Request failed (${res.status})`);
  return data;
}

function toast(msg) {
  if (!msg) return; // a cancelled confirmation needs no message
  const t = $("#toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove("show"), 2600);
}

/** A confirm / cancel box for anything that changes money, prices, access or the live server. */
function confirmBox({ title, message, confirm = "Confirm", danger = false }) {
  return new Promise((resolve) => {
    const d = $("#confirm-dialog");
    d.innerHTML = `<form method="dialog" class="confirm">
      <div class="confirm-icon ${danger ? "danger" : ""}">${danger ? "!" : "?"}</div>
      <h3>${esc(title)}</h3><p>${esc(message)}</p>
      <div class="confirm-actions"><button class="btn outline" value="cancel">Cancel</button><button class="btn ${danger ? "danger-solid" : "primary"}" value="ok" autofocus>${esc(confirm)}</button></div>
    </form>`;
    d.returnValue = "";
    d.onclose = () => resolve(d.returnValue === "ok");
    d.showModal();
  });
}

/** Stops the action quietly when the confirmation is cancelled. */
async function sure(opts) {
  if (!(await confirmBox(opts))) throw new Error("");
}

async function act(fn, ok) {
  try {
    await fn();
    if (ok) toast(ok);
    await loadAll();
  } catch (e) {
    toast(e.message);
  }
}

// ------------------------------------------------------------------ login

let phone = "";
const otpBoxes = [...document.querySelectorAll("#otp input")];
const busy = (btn, on) => {
  btn.classList.toggle("loading", on);
  btn.disabled = on;
};
const otpValue = () => otpBoxes.map((i) => i.value).join("");
/** Lights one wire to the lock per digit typed; all six open the lock. */
function syncVault() {
  const v = $("#vault");
  if (!v) return;
  otpBoxes.forEach((box, i) => {
    v.querySelector(`path[data-i="${i}"]`)?.classList.toggle("lit", Boolean(box.value));
    box.classList.toggle("filled", Boolean(box.value));
  });
  v.classList.toggle("open", otpValue().length === 6);
}
document.querySelector("#otp")?.addEventListener("input", syncVault);

// WhatsApp codes can't be autofilled like SMS. "Paste code" reads the code copied with WhatsApp's
// "Copy code" button; once the browser has allowed it, coming back to the tab fills it in by itself.
let pastedCode = "";
async function pasteFromClipboard(manual) {
  if ($("#code-form").classList.contains("hidden") || !navigator.clipboard?.readText) return;
  try {
    const m = /(?:^|\D)(\d{6})(?!\d)/.exec(await navigator.clipboard.readText());
    if (!m || (!manual && m[1] === pastedCode)) return manual && toast("No 6-digit code copied yet. Tap \"Copy code\" in WhatsApp first.");
    pastedCode = m[1];
    setOtp(m[1]);
  } catch {
    if (manual) toast("Allow pasting in your browser, or type the code.");
  }
}
$("#paste-code").addEventListener("click", () => pasteFromClipboard(true));
window.addEventListener("focus", async () => {
  try {
    if ((await navigator.permissions?.query({ name: "clipboard-read" }))?.state === "granted") pasteFromClipboard(false);
  } catch {}
});
function setOtp(digits) {
  otpBoxes.forEach((box, i) => (box.value = digits[i] ?? ""));
  $("#code").value = otpValue();
  syncVault();
  otpBoxes[Math.min(digits.length, 5)].focus();
  if (digits.length === 6) $("#code-form").requestSubmit();
}
otpBoxes.forEach((box, i) => {
  box.addEventListener("input", () => {
    const digits = box.value.replace(/\D/g, "");
    $("#otp").classList.remove("bad");
    // A pasted or autofilled code lands in one box: spread it out.
    if (digits.length > 1) return setOtp((otpValue().slice(0, i) + digits).slice(0, 6));
    box.value = digits;
    $("#code").value = otpValue();
    if (digits && i < 5) otpBoxes[i + 1].focus();
    if (otpValue().length === 6) $("#code-form").requestSubmit();
  });
  box.addEventListener("keydown", (e) => {
    if (e.key === "Backspace" && !box.value && i > 0) otpBoxes[i - 1].focus();
    if (e.key === "ArrowLeft" && i > 0) otpBoxes[i - 1].focus();
    if (e.key === "ArrowRight" && i < 5) otpBoxes[i + 1].focus();
  });
  box.addEventListener("paste", (e) => {
    const digits = (e.clipboardData?.getData("text") ?? "").replace(/\D/g, "").slice(0, 6);
    if (digits) {
      e.preventDefault();
      setOtp(digits);
    }
  });
});

let resendTimer = null;
function startResendCountdown(seconds = 30) {
  clearInterval(resendTimer);
  let left = seconds;
  $("#resend").disabled = true;
  $("#resend").innerHTML = `Resend in <span id="resend-in">${left}</span>s`;
  resendTimer = setInterval(() => {
    left -= 1;
    if (left > 0) return void ($("#resend-in").textContent = left);
    clearInterval(resendTimer);
    $("#resend").disabled = false;
    $("#resend").textContent = "Resend code";
  }, 1000);
}
function showStep(step) {
  const code = step === "code";
  $("#login-step-phone").classList.toggle("hidden", code);
  $("#phone-form").classList.toggle("hidden", code);
  $("#login-step-code").classList.toggle("hidden", !code);
  $("#code-form").classList.toggle("hidden", !code);
  $("#login-error").textContent = "";
  if (code) {
    setOtp("");
    otpBoxes[0].focus();
  } else $("#phone").focus();
}
async function sendCode() {
  phone = (await api("/auth/otp/request", { body: { phone: $("#phone").value } })).phone;
  $("#code-sent-to").textContent = phone;
  startResendCountdown();
}
$("#phone-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("#login-error").textContent = "";
  busy($("#send-code"), true);
  try {
    await sendCode();
    showStep("code");
  } catch (err) {
    $("#login-error").textContent = err.message;
  } finally {
    busy($("#send-code"), false);
  }
});
$("#change-number").addEventListener("click", () => showStep("phone"));
$("#resend").addEventListener("click", async () => {
  try {
    await sendCode();
    toast("A new code is on its way");
  } catch (err) {
    $("#login-error").textContent = err.message;
  }
});
$("#code-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("#login-error").textContent = "";
  if (otpValue().length !== 6) {
    $("#login-error").textContent = "Enter all 6 digits of the code.";
    return;
  }
  if ($("#verify-code").disabled) return;
  busy($("#verify-code"), true);
  try {
    const s = await api("/auth/otp/verify", { body: { phone, code: otpValue() } });
    if (s.user.role !== "admin" && s.user.role !== "supplier") {
      await api("/auth/logout", { body: { refreshToken: s.refreshToken } }).catch(() => {});
      throw new Error("This number doesn't have dashboard access.");
    }
    saveSession(s);
    start();
  } catch (err) {
    $("#login-error").textContent = err.message;
    $("#otp").classList.add("bad");
    setOtp("");
  } finally {
    busy($("#verify-code"), false);
  }
});
function logout() {
  if (session) fetch("/v1/auth/logout", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ refreshToken: session.refreshToken }) });
  saveSession(null);
  location.reload();
}
$("#logout").addEventListener("click", logout);

// An unattended dashboard signs itself out after 3 hours without activity (the apps never do).
let lastActive = Date.now();
["click", "keydown", "mousemove", "touchstart"].forEach((ev) => document.addEventListener(ev, () => (lastActive = Date.now()), { passive: true }));
setInterval(() => {
  if (session && Date.now() - lastActive > 3 * 60 * 60_000) {
    logout();
    toast("Signed out after 3 hours without activity");
  }
}, 60_000);

// ------------------------------------------------------------------ data

const state = { bookings: [], staff: [], payments: [], dashboard: null };

async function loadAll() {
  const day = $("#day").value;
  const now = new Date();
  const from = day === "today" ? new Date(now.toDateString()) : day === "upcoming" ? new Date(now.getTime() - 12 * 3600e3) : undefined;
  const to = day === "today" ? new Date(new Date(now.toDateString()).getTime() + 86400e3) : undefined;
  const q = new URLSearchParams({ limit: "300", status: "requested,confirmed,assigned,en_route,arrived,in_progress,completed" });
  if (from) q.set("from", from.toISOString());
  if (to) q.set("to", to.toISOString());
  const [bookings, staff, dashboard, payments, calls] = await Promise.all([
    api(`/admin/bookings?${q}`),
    api("/admin/staff"),
    api("/admin/dashboard"),
    api("/admin/payments?limit=100"),
    api("/admin/calls/summary?days=30").catch(() => null),
  ]);
  Object.assign(state, { bookings, staff, dashboard, payments, calls });
  render();
}

// ------------------------------------------------------------------ render

function render() {
  renderKpis();
  renderBoard();
  renderStaff();
  renderPayments();
  renderMap();
}

function renderKpis() {
  const d = state.dashboard;
  if (!d) return;
  const today = Object.values(d.today).reduce((a, b) => a + b, 0);
  $("#kpis").innerHTML = [
    [`${d.awaitingConfirmation}`, "Survey jobs to confirm", d.awaitingConfirmation > 0, "survey"],
    [`${d.awaitingPayment ?? 0}`, "Awaiting customer payment", false, "clock"],
    [`${today}`, "Jobs scheduled today", false, "calendar"],
    [`${(d.today.en_route ?? 0) + (d.today.arrived ?? 0) + (d.today.in_progress ?? 0)}`, "Jobs live now", false, "live"],
    [`${d.staff.available} / ${d.staff.onDuty}`, "Teams available / on duty", false, "staff"],
    [aed(d.collectedTodayAed), "Collected today", false, "wallet"],
    ...(state.calls
      ? [[
          `${state.calls.inApp.minutes} min`,
          `In-app calls, 30 days (${state.calls.inApp.answered} of ${state.calls.inApp.calls} answered, free)`,
          false,
          "calls",
        ]]
      : []),
  ]
    .map(([v, l, alert, ic]) => `<div class="kpi ${alert ? "alert" : ""}"><i class="kpi-ico">${icon(ic, 17)}</i><b>${esc(v)}</b><span>${esc(l)}</span></div>`)
    .join("");
}

// Prepaid bookings sit in "Awaiting payment" (no dispatch) until the customer pays, which
// confirms them automatically. Survey-priced jobs are confirmed by the office.
const COLUMNS = [
  ["Awaiting payment", (b) => b.status === "requested" && b.awaitingPayment],
  ["Survey requests", (b) => b.status === "requested" && !b.awaitingPayment],
  ["Paid · needs team", (b) => b.status === "confirmed"],
  ["Team assigned", (b) => b.status === "assigned"],
  ["Live now", (b) => ["en_route", "arrived", "in_progress"].includes(b.status)],
  ["Completed", (b) => b.status === "completed"],
];

function renderBoard() {
  const term = $("#search").value.trim().toLowerCase();
  const match = (b) =>
    !term || [b.reference, b.customer?.fullName, b.customer?.phone, b.address.area, b.service.name].join(" ").toLowerCase().includes(term);
  $("#board").innerHTML = COLUMNS.map(([title, inColumn], i) => {
    const items = state.bookings.filter((b) => inColumn(b) && match(b));
    return `<div class="col c${i} ${items.length ? "" : "is-empty"}"><h3>${esc(title)} <em>${items.length}</em></h3>${items.map(card).join("") || '<p class="muted" style="margin:2px 6px 0">Nothing here</p>'}</div>`;
  }).join("");
}

/** "Start by 08:30", or "Late" once the start window has passed without the job starting. */
function startWindowNote(b) {
  if (!["assigned", "en_route", "arrived"].includes(b.status) || dispatchSettings.graceMinutes == null) return "";
  const by = new Date(new Date(b.scheduledAt).getTime() + dispatchSettings.graceMinutes * 60e3);
  const t = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Dubai" }).format(by);
  const late = Date.now() > by.getTime();
  const soon = !late && by.getTime() - Date.now() < 3 * 3600e3;
  return late
    ? `<div class="meta late">⏰ LATE · had to start by ${t} (penalty applies)</div>`
    : soon
      ? `<div class="meta">⏱ Start by ${t}</div>`
      : "";
}

function card(b) {
  const team = b.team.map((m) => esc(m.displayName) + (m.isLead ? " ★" : "") + (m.partner ? " (supplier)" : "")).join(", ");
  const actions = [];
  if (b.status === "requested" && !b.awaitingPayment) actions.push(`<button class="btn primary small" data-act="confirm" data-id="${b.id}">Confirm</button>`);
  if (["requested", "confirmed", "assigned"].includes(b.status) && !b.awaitingPayment) actions.push(`<button class="btn gold small" data-act="assign" data-id="${b.id}">${b.team.length ? "Reassign" : "Assign team"}</button>`);
  if (b.paymentStatus === "unpaid" && b.status !== "cancelled" && (b.pricing === "inspection" || b.priceAed == null)) {
    actions.push(`<button class="btn ${b.priceAed == null ? "primary" : "outline"} small" data-act="price" data-id="${b.id}">${b.priceAed == null ? "Send quote" : "Change quote"}</button>`);
  }
  if (b.team.length) actions.push(`<button class="btn outline small" data-act="chat" data-id="${b.id}">Job chat</button>`);
  if (b.status !== "completed") actions.push(`<button class="btn danger small" data-act="cancel" data-id="${b.id}">Cancel</button>`);
  if (b.paymentStatus === "deposit_paid") actions.push(`<button class="btn gold small" data-act="cash" data-id="${b.id}">Cash collected</button>`);
  if (["paid", "partially_refunded", "deposit_paid"].includes(b.paymentStatus)) actions.push(`<button class="btn outline small" data-act="refund" data-id="${b.id}">Refund</button>`);
  if (b.status === "completed" && (b.paymentStatus === "paid" || b.paymentStatus === "partially_refunded"))
    actions.push(`<button class="btn outline small" data-act="invoice" data-id="${b.id}">${b.invoiceSentAt ? "Resend invoice" : "Email invoice"}</button>`);
  return `<div class="card">
    <div class="row"><span class="title">${esc(b.service.name)}</span><span class="pill ${b.awaitingPayment ? "awaiting" : b.status}">${b.awaitingPayment ? "Awaiting payment" : LABEL[b.status]}</span></div>
    <div class="meta">${esc(b.reference)} · ${when(b.scheduledAt)}</div>
    <div class="meta">👤 ${esc(b.customer?.fullName ?? "Customer")} · <a href="tel:${esc(b.customer?.phone)}">${esc(b.customer?.phone ?? "")}</a></div>
    <div class="meta">📍 ${esc([b.address.unit, b.address.building, b.address.area].filter(Boolean).join(", "))}</div>
    <div class="row"><span class="meta">${esc(b.property.type)} · ${esc(b.property.size)}</span><b>${b.discountAed ? `<s class="muted">${aed(b.priceAed)}</s> ${aed(b.amountDueAed)}` : aed(b.priceAed)}</b></div>
    ${b.frequency && b.frequency !== "one_time" ? `<div class="meta">↻ Repeats ${b.frequency === "weekly" ? "weekly" : "every 2 weeks"}${b.repeatOfId ? " · next visit in series" : ""}</div>` : ""}
    ${b.discountAed ? `<div class="meta">🏷️ Discount ${aed(b.discountAed)}${b.promoCode ? ` · code ${esc(b.promoCode)}` : ""}</div>` : ""}
    ${b.awaitingPayment ? `<div class="meta warn">⏳ Waiting for the customer to pay. It is confirmed automatically once paid.</div>` : ""}
    ${startWindowNote(b)}
    <div class="row"><span class="pill ${b.paymentStatus}">${esc(payStatus(b.paymentStatus))} · ${esc(payMethod(b.paymentMethod))}</span></div>
    ${b.paymentStatus === "deposit_paid" ? `<div class="meta warn">💵 Deposit paid online · team collects ${aed(b.cashDueAed)} in cash on the day</div>` : ""}
    ${team ? `<div class="meta">🧑‍🔧 ${team}</div>` : ""}
    ${b.notes ? `<div class="meta">📝 ${esc(b.notes)}</div>` : ""}
    ${b.photoCount ? `<div class="meta ${b.priceAed == null ? "warn" : ""}">📷 <a href="#" data-act="photos" data-id="${b.id}">${b.photoCount} photo${b.photoCount === 1 ? "" : "s"} from the customer</a>${b.priceAed == null ? " · review and send the quote" : ""}</div>` : ""}
    ${b.invoiceSentAt ? `<div class="meta">✉️ Invoice emailed ${when(b.invoiceSentAt)}</div>` : ""}
    <div class="actions">${actions.join("")}</div>
  </div>`;
}

$("#board").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-act]");
  if (!btn) return;
  e.preventDefault();
  const b = state.bookings.find((x) => x.id === btn.dataset.id);
  ({ confirm: confirmBooking, assign: assignTeam, price: setPrice, photos: setPrice, chat: jobChat, cancel: cancelBooking, refund: refundBooking, invoice: emailInvoice, cash: collectCash })[btn.dataset.act](b);
});

const emailInvoice = (b) =>
  act(async () => {
    const r = await api(`/admin/bookings/${b.id}/invoice/email`, { body: {} });
    if (!r.sentTo) throw new Error("The customer has no email address yet. They were asked to add one in the app.");
    toast(`Invoice emailed to ${r.sentTo}`);
  });
const confirmBooking = (b) => act(() => api(`/admin/bookings/${b.id}/confirm`, { body: {} }), `${b.reference} confirmed`);

function modal(html, onSubmit) {
  const dlg = $("#modal");
  dlg.onclose = () => dlg.classList.remove("wide");
  $("#modal-body").innerHTML = html;
  $("#modal-body").onsubmit = async (e) => {
    if (e.submitter?.value === "cancel") return;
    e.preventDefault();
    try {
      await onSubmit(new FormData($("#modal-body")));
      dlg.close();
      if (session.user.role === "admin") await loadAll();
    } catch (err) {
      toast(err.message);
    }
  };
  dlg.showModal();
}

function assignTeam(b) {
  const skilled = (s) => !s.skills.length || s.skills.includes(b.service.key);
  const list = [...state.staff].filter((s) => s.active).sort((a, z) => Number(skilled(z)) - Number(skilled(a)) || a.displayName.localeCompare(z.displayName));
  const current = new Set(b.team.map((m) => m.id));
  modal(
    `<h2>Assign team · ${esc(b.reference)}</h2>
     <p class="muted">${esc(b.service.name)} · ${when(b.scheduledAt)} · ${esc(b.address.area)}</p>
     <div class="checklist">${list
       .map(
         (s) => `<label><input type="checkbox" name="staff" value="${s.id}" ${current.has(s.id) ? "checked" : ""}/>
           ${esc(s.displayName)} <small>${STAFF_LABEL[s.status]}${skilled(s) ? "" : " · other skills"}${s.currentBooking ? ` · on ${esc(s.currentBooking.reference)}` : ""}</small></label>`,
       )
       .join("")}</div>
     <label>Team lead<select name="lead">${list.map((s) => `<option value="${s.id}" ${b.team.find((m) => m.isLead)?.id === s.id ? "selected" : ""}>${esc(s.displayName)}</option>`).join("")}</select></label>
     <div class="modal-actions"><button class="btn outline" value="cancel" formnovalidate>Close</button><button class="btn primary">Assign</button></div>`,
    async (form) => {
      const staffIds = form.getAll("staff");
      if (!staffIds.length) throw new Error("Choose at least one team member");
      const lead = staffIds.includes(form.get("lead")) ? form.get("lead") : staffIds[0];
      await api(`/admin/bookings/${b.id}/assign`, { body: { staffIds, leadId: lead } });
      toast(`Team assigned to ${b.reference}`);
    },
  );
}

async function setPrice(b) {
  // Photos the customer sent for this quote (signed links, shown as a gallery to price from).
  const photos = b.photoCount ? await api(`/bookings/${b.id}/photos`).catch(() => []) : [];
  const canQuote = b.paymentStatus === "unpaid" && b.status !== "cancelled";
  const gallery = photos.length
    ? `<div class="photo-grid">${photos.map((p, i) => `<a href="${esc(p.url)}" target="_blank" rel="noopener" title="Open full size"><img src="${esc(p.url)}" alt="Customer photo ${i + 1}" loading="lazy" /></a>`).join("")}</div>
       <p class="muted small">${photos.length} photo${photos.length === 1 ? "" : "s"} from ${esc(b.customer?.fullName ?? "the customer")}. Click a photo to open it full size.</p>`
    : `<p class="muted">No photos were sent with this request.</p>`;
  if (!canQuote) {
    modal(`<h2>Customer photos · ${esc(b.reference)}</h2>${gallery}<div class="modal-actions"><button class="btn outline" value="cancel" formnovalidate>Close</button></div>`, async () => {});
    $("#modal").classList.add("wide");
    return;
  }
  modal(
    `<h2>${b.priceAed == null ? "Send quote" : "Change quote"} · ${esc(b.reference)}</h2>
     <p class="muted">${esc(b.service.name)} · ${esc(b.property.type)} · ${esc(b.property.size)}${b.notes ? ` · “${esc(b.notes)}”` : ""}</p>
     ${gallery}
     <p class="muted">The customer is notified at once and can pay securely in the app. The team lead can also quote on site from the staff app.</p>
     <label>Price (AED, VAT included)<input name="price" type="number" min="1" max="1000000" required value="${b.priceAed ?? ""}" /></label>
     <label>What it covers (optional)<input name="note" maxlength="200" placeholder="e.g. king-size mattress, both sides" /></label>
     <div class="modal-actions"><button class="btn outline" value="cancel" formnovalidate>Close</button><button class="btn primary">Save price</button></div>`,
    async (form) => {
      const note = String(form.get("note") || "").trim();
      await api(`/admin/bookings/${b.id}/price`, { body: { priceAed: Number(form.get("price")), ...(note ? { note } : {}) } });
      toast("Quote sent to the customer");
    },
  );
  if (photos.length) $("#modal").classList.add("wide");
}

/** Read (and join) the chat between the customer and the team. Contact details are removed automatically. */
async function jobChat(b) {
  const thread = await api(`/bookings/${b.id}/messages`);
  const lines = thread.messages.length
    ? thread.messages
        .map((m) => `<div class="chat-line ${m.sender}"><b>${esc(m.senderName)}</b> <small class="muted">${when(m.createdAt)}</small>${m.redacted ? ' <span class="pill awaiting">contact details removed</span>' : ""}<div>${esc(m.body)}</div></div>`)
        .join("")
    : '<p class="muted">No messages yet.</p>';
  modal(
    `<h2>Job chat · ${esc(b.reference)}</h2>
     <p class="muted">Between ${esc(b.customer?.fullName ?? "the customer")} and ${esc(b.team.map((m) => m.displayName).join(", "))}. Phone numbers, emails and messaging links are removed automatically.</p>
     <div class="chat-log">${lines}</div>
     ${thread.open ? '<label>Message as the Xtreme team<textarea name="body" rows="2" maxlength="1000" placeholder="Write to the customer and team"></textarea></label>' : ""}
     <div class="modal-actions"><button class="btn outline" value="cancel" formnovalidate>Close</button>${thread.open ? '<button class="btn primary">Send</button>' : ""}</div>`,
    async (form) => {
      const body = String(form.get("body") || "").trim();
      if (!body) throw new Error("Write a message first");
      await api(`/bookings/${b.id}/messages`, { body: { body } });
      toast("Message sent");
    },
  );
  $("#modal").classList.add("wide");
}

function cancelBooking(b) {
  modal(
    `<h2>Cancel ${esc(b.reference)}?</h2>
     <p class="muted">The customer and team are notified. Paid bookings are refunded automatically.</p>
     <label>Reason<input name="reason" placeholder="e.g. customer requested" /></label>
     <div class="modal-actions"><button class="btn outline" value="cancel" formnovalidate>Keep booking</button><button class="btn danger">Cancel booking</button></div>`,
    async (form) => {
      await api(`/admin/bookings/${b.id}/status`, { body: { status: "cancelled", reason: form.get("reason") || undefined } });
      toast(`${b.reference} cancelled`);
    },
  );
}

const collectCash = (b) =>
  act(async () => {
    await sure({ title: `Cash collected · ${b.reference}`, message: `Confirm the team collected ${aed(b.cashDueAed)} in cash from the customer. The booking is then marked as paid and the invoice is sent.`, confirm: "Cash collected" });
    await api(`/bookings/${b.id}/cash-collected`, { body: {} });
  }, `${b.reference}: cash recorded, booking paid`);

async function refundBooking(b) {
  const payments = (await api(`/bookings/${b.id}/payments`)).filter((p) => p.status === "captured" || p.status === "partially_refunded");
  const p = payments[0];
  if (!p) return toast("No refundable payment");
  const left = p.amountAed - p.refundedAed;
  modal(
    `<h2>Refund · ${esc(b.reference)}</h2>
     <p class="muted">Paid ${aed(p.amountAed)} by ${esc(p.method)}. Up to ${aed(left)} can be refunded.</p>
     <label>Amount (AED)<input name="amount" type="number" step="0.01" min="0.01" max="${left}" value="${left}" required /></label>
     <label>Reason<input name="reason" required minlength="3" placeholder="e.g. late arrival" /></label>
     <div class="modal-actions"><button class="btn outline" value="cancel" formnovalidate>Close</button><button class="btn primary">Refund</button></div>`,
    async (form) => {
      await sure({
        title: `Refund ${aed(Number(form.get("amount")))}?`,
        message: p.method === "cash" ? "This records that the cash was handed back to the customer. Hand it back in person." : "The money goes back to the customer's card through Ziina. This cannot be undone.",
        confirm: "Refund",
        danger: true,
      });
      await api(`/admin/payments/${p.id}/refund`, { body: { amountAed: Number(form.get("amount")), reason: form.get("reason") } });
      toast("Refund issued");
    },
  );
}

// ------------------------------------------------------------------ staff directory

const SKILLS = {
  regular: "Regular cleaning", deep: "Deep cleaning", move: "Move in / out", postcon: "Post-construction",
  kitbath: "Kitchen & bathroom", carpet: "Carpet & sofa", ac: "AC ducts", pest: "Pest control",
  tank: "Water tank", facade: "Facade & windows", kitchenex: "Kitchen exhaust", laundry: "Laundry",
  drapery: "Curtains", helper: "Nanny & helper", fm: "Facilities mgmt", disinfect: "Disinfection",
};

function renderStaff() {
  const term = $("#staff-search").value.trim().toLowerCase();
  const filter = $("#staff-filter").value;
  const rows = state.staff.filter(
    (s) =>
      (filter === "all" || (filter === "active" ? s.active : !s.active)) &&
      (!term || [s.displayName, s.employeeCode, s.phone, s.teamName, s.jobTitle, s.email].join(" ").toLowerCase().includes(term)),
  );
  $("#staff-table").innerHTML = `<tr><th>Name</th><th>Code</th><th>Mobile</th><th>Role / team</th><th>Status</th><th>Emergency contact</th><th>Joined</th><th></th></tr>${rows
    .map(
      (s) => `<tr class="clickable" data-open="${s.id}">
      <td><b>${esc(s.displayName)}</b>${s.email ? `<br><small class="muted">${esc(s.email)}</small>` : ""}</td>
      <td>${esc(s.employeeCode)}</td><td>${esc(s.phone ?? "")}</td>
      <td>${esc(s.jobTitle ?? "—")}${s.teamName ? `<br><small class="muted">${esc(s.teamName)}</small>` : ""}${s.isSupplier ? `<br><span class="pill awaiting">Supplier${s.supplierCompany ? ` · ${esc(s.supplierCompany)}` : ""}</span>` : ""}</td>
      <td><span class="pill" style="background:${STAFF_COLOR[s.status]}22;color:${STAFF_COLOR[s.status]}">${STAFF_LABEL[s.status]}</span>${s.active ? "" : ' <span class="pill cancelled">inactive</span>'}${s.currentBooking ? `<br><small class="muted">on ${esc(s.currentBooking.reference)}</small>` : ""}</td>
      <td>${s.emergencyContactName ? `${esc(s.emergencyContactName)}<br><small class="muted">${esc(s.emergencyContactPhone ?? "")}</small>` : '<small class="muted">—</small>'}</td>
      <td>${esc(s.joinedOn ?? "—")}</td>
      <td><button class="btn outline small" data-edit="${s.id}">Edit</button></td></tr>`,
    )
    .join("") || '<tr><td colspan="8" class="muted">No staff match.</td></tr>'}`;
}
$("#staff-search").addEventListener("input", renderStaff);
$("#staff-filter").addEventListener("change", renderStaff);
$("#staff-table").addEventListener("click", (e) => {
  const row = e.target.closest("[data-edit],[data-open]");
  if (!row) return;
  staffForm(state.staff.find((s) => s.id === (row.dataset.edit ?? row.dataset.open)));
});
$("#add-staff").addEventListener("click", () => staffForm(null));
$("#export-staff").addEventListener("click", async () => {
  const res = await fetch("/v1/admin/staff.csv", { headers: { Authorization: `Bearer ${session.accessToken}` } });
  if (!res.ok) return toast("Export failed");
  const url = URL.createObjectURL(await res.blob());
  Object.assign(document.createElement("a"), { href: url, download: `xtreme-staff-${new Date().toISOString().slice(0, 10)}.csv` }).click();
  URL.revokeObjectURL(url);
});

/** One form for adding and editing: contact, job, emergency contact, skills, notes. */
async function staffForm(s) {
  if (s) s = await api(`/admin/staff/${s.id}`);
  const v = (k) => esc(s?.[k] ?? "");
  const login = s?.login;
  const history = s ? await api(`/admin/audit?targetType=staff&targetId=${s.id}&limit=20`).catch(() => []) : [];
  const supplierList = await api("/admin/suppliers").catch(() => []);
  $("#modal").classList.add("wide");
  modal(
    `<h2>${s ? `Edit ${esc(s.displayName)}` : "Add staff member"}</h2>
     ${s ? "" : '<p class="muted">They sign in to the Xtreme-Cleaning Partner app under <b>Staff sign in</b> with their Staff ID (the employee code) and the password you set here.</p>'}
     ${
       s
         ? `<div class="signin-box">
              <div><b>App sign-in</b><div class="muted">Staff ID <code>${esc(login.staffId)}</code> · ${
                login.locked ? '<span class="pill cancelled">locked after wrong passwords</span>' : login.hasPassword ? `password set ${login.passwordSetAt ? when(login.passwordSetAt) : ""}` : "no password yet"
              }</div><div id="new-pw" class="muted"></div></div>
              <button type="button" class="btn gold small" id="reset-pw">${login.hasPassword ? "Reset password" : "Create password"}</button>
            </div>`
         : ""
     }
     <div class="form-grid">
       <label>Full name<input name="displayName" required minlength="2" value="${v("displayName")}" /></label>
       <label>Employee code<input name="employeeCode" required value="${v("employeeCode")}" /></label>
       <label>Mobile number<input name="phone" required value="${v("phone")}" placeholder="050 123 4567" /></label>
       <label>Email<input name="email" type="email" value="${v("email")}" /></label>
       <label>Job title<input name="jobTitle" value="${v("jobTitle")}" placeholder="e.g. Senior cleaner" /></label>
       <label>Team<input name="teamName" value="${v("teamName")}" placeholder="e.g. Gold Team" /></label>
       <label>Works for<select name="supplierId"><option value="">Xtreme (own staff)</option>${supplierList
         .filter((x) => x.active || x.id === s?.supplierId)
         .map((x) => `<option value="${x.id}" ${s?.supplierId === x.id ? "selected" : ""}>Supplier: ${esc(x.name)} (customer numbers hidden)</option>`)
         .join("")}</select><small class="muted">Add supplier companies in the Suppliers tab.</small></label>
       <label>Emergency contact name<input name="emergencyContactName" value="${v("emergencyContactName")}" /></label>
       <label>Emergency contact phone<input name="emergencyContactPhone" value="${v("emergencyContactPhone")}" /></label>
       <label>Joined on<input name="joinedOn" type="date" value="${v("joinedOn")}" /></label>
       ${s ? "" : '<label>App password (optional)<input name="password" minlength="8" autocomplete="new-password" placeholder="At least 8 characters, or set it later" /></label>'}
       <label>New order alerts<select name="notifyNewOrders"><option value="true" ${s?.notifyNewOrders !== false ? "selected" : ""}>On: push for every new order</option><option value="false" ${s?.notifyNewOrders === false ? "selected" : ""}>Off: only jobs assigned to them</option></select></label>
       <label>Status<select name="active"><option value="true" ${s?.active !== false ? "selected" : ""}>Active</option><option value="false" ${s?.active === false ? "selected" : ""}>Inactive (can't sign in to jobs)</option></select></label>
       <label class="full">Skills (empty = can do every service)
         <div class="checklist" style="grid-template-columns:repeat(4,1fr);max-height:none">${Object.entries(SKILLS).map(([k, label]) => `<label style="padding:6px 8px;font-size:13px"><input type="checkbox" name="skills" value="${k}" ${s?.skills?.includes(k) ? "checked" : ""}/>${label}</label>`).join("")}</div>
       </label>
       <label class="full">Internal notes<textarea name="notes" rows="3">${v("notes")}</textarea></label>
     </div>
     ${
       history.length
         ? `<details><summary class="muted">Change history (${history.length})</summary>${history.map(logLine).join("")}</details>`
         : ""
     }
     <div class="modal-actions"><button class="btn outline" value="cancel" formnovalidate>Close</button><button class="btn primary">${s ? "Save changes" : "Add staff member"}</button></div>`,
    async (form) => {
      const body = {
        displayName: form.get("displayName"),
        employeeCode: form.get("employeeCode"),
        phone: form.get("phone"),
        email: form.get("email") || null,
        jobTitle: form.get("jobTitle") || null,
        teamName: form.get("teamName") || null,
        emergencyContactName: form.get("emergencyContactName") || null,
        emergencyContactPhone: form.get("emergencyContactPhone") || null,
        joinedOn: form.get("joinedOn") || null,
        notes: form.get("notes") || null,
        skills: form.getAll("skills"),
        notifyNewOrders: form.get("notifyNewOrders") === "true",
        supplierId: form.get("supplierId") || null,
      };
      if (s) {
        await api(`/admin/staff/${s.id}`, { method: "PATCH", body: { ...body, active: form.get("active") === "true" } });
        toast("Staff details saved");
      } else {
        const password = form.get("password");
        await api("/admin/staff", { body: { ...body, ...(password ? { password } : {}) } });
        toast(password ? `Staff member added. Staff ID ${body.employeeCode}` : "Staff member added. Create their app password from Edit.");
      }
    },
  );
  $("#reset-pw")?.addEventListener("click", async () => {
    if (!(await confirmBox({ title: "Create a new password?", message: `${s.displayName}'s current password stops working and they are signed out.`, confirm: "Create password", danger: true }))) return;
    try {
      const r = await api(`/admin/staff/${s.id}/password`, { body: {} });
      $("#new-pw").innerHTML = `New password: <code class="pw">${esc(r.password)}</code> <button type="button" class="btn outline small" id="copy-pw">Copy</button><br/>Give it to ${esc(s.displayName)} privately. It is shown only once.`;
      $("#copy-pw").onclick = () => navigator.clipboard.writeText(r.password).then(() => toast("Password copied"));
    } catch (err) {
      toast(err.message);
    }
  });
}

// ------------------------------------------------------------------ customers

/** The customer's photo (signed links load from this server), or their initials. */
function photo(u) {
  const at = u.avatarUrl?.indexOf("/v1/avatars/") ?? -1;
  if (at >= 0) return `<img class="avatar" src="${esc(u.avatarUrl.slice(at))}" alt="" loading="lazy" />`;
  const initials = (u.fullName ?? "?").split(" ").map((p) => p[0]).join("").slice(0, 2).toUpperCase();
  return `<span class="avatar">${esc(initials)}</span>`;
}

async function loadCustomers() {
  const q = $("#customer-search").value.trim();
  const rows = await api(`/admin/customers?limit=100${q ? `&q=${encodeURIComponent(q)}` : ""}`);
  $("#customers-table").innerHTML = `<tr><th>Name</th><th>Mobile</th><th>Email</th><th>Bookings</th><th>Joined</th><th></th></tr>${rows
    .map(
      (u) => `<tr><td><span class="cust">${photo(u)}<b>${esc(u.fullName ?? "—")}</b></span>${u.blocked ? ' <span class="pill cancelled">suspended</span>' : ""}</td>
      <td>${esc(u.phone ?? "—")}</td><td>${esc(u.email ?? "—")}</td><td>${u.bookings}</td><td>${when(u.createdAt)}</td>
      <td><button class="btn ${u.blocked ? "outline" : "danger"} small" data-block="${u.id}" data-blocked="${u.blocked}">${u.blocked ? "Restore" : "Suspend"}</button></td></tr>`,
    )
    .join("") || '<tr><td colspan="6" class="muted">No customers found.</td></tr>'}`;
}
let customerTimer = null;
$("#customer-search").addEventListener("input", () => {
  clearTimeout(customerTimer);
  customerTimer = setTimeout(() => loadCustomers().catch((e) => toast(e.message)), 300);
});
$("#customers-table").addEventListener("click", async (e) => {
  const btn = e.target.closest("button[data-block]");
  if (!btn) return;
  const blocked = btn.dataset.blocked !== "true";
  const ok = await confirmBox(
    blocked
      ? { title: "Suspend this customer?", message: "They are signed out and can't book until restored.", confirm: "Suspend", danger: true }
      : { title: "Restore this customer?", message: "They can sign in and book again.", confirm: "Restore" },
  );
  if (!ok) return;
  api(`/admin/users/${btn.dataset.block}/block`, { body: { blocked } })
    .then(() => (toast(blocked ? "Customer suspended" : "Customer restored"), loadCustomers()))
    .catch((err) => toast(err.message));
});

// ------------------------------------------------------------------ admin & IT

const ACTION_LABEL = {
  "staff.created": "added staff member",
  "staff.updated": "edited staff member",
  "staff.deactivated": "deactivated staff member",
  "staff.activated": "re-activated staff member",
  "staff.exported": "downloaded the staff list",
  "admin.added": "gave admin access",
  "admin.removed": "removed admin access",
  "settings.company_updated": "changed company contacts",
  "user.blocked": "suspended a customer",
  "user.unblocked": "restored a customer",
};
function logLine(l) {
  const who = l.actor ? esc(l.actor.name ?? l.actor.phone) : "System";
  const fields = l.details && typeof l.details === "object" ? Object.entries(l.details).filter(([, d]) => d && typeof d === "object" && "to" in d) : [];
  const name = l.details?.name ? ` <b>${esc(l.details.name)}</b>` : "";
  return `<div class="log"><span><b>${who}</b> ${ACTION_LABEL[l.action] ?? esc(l.action)}${name}</span>
    ${fields.length ? `<span>${fields.map(([k, d]) => `<code>${esc(k)}</code> ${esc(d.from ?? "—")} → ${esc(d.to ?? "—")}`).join("<br>")}</span>` : ""}
    <small>${when(l.at)}</small></div>`;
}

async function loadDeploy() {
  const d = await api("/admin/deploy");
  $("#deploy-now").disabled = !d.configured;
  $("#deploy-status").innerHTML = !d.configured
    ? "Not set up yet: on Render open the service, <b>Settings → Deploy Hook</b>, copy the URL and add it as <code>RENDER_DEPLOY_HOOK_URL</code> in Environment."
    : d.last
      ? `Last deploy requested ${when(d.last.at)} by ${esc(d.last.actor?.name ?? "an admin")}.`
      : "Ready. No deploy requested from here yet.";
}

$("#deploy-now").addEventListener("click", async () => {
  try {
    await sure({ title: "Deploy the latest version?", message: "Render rebuilds and restarts the server with the newest code. It takes 2–5 minutes and runs any database updates.", confirm: "Deploy now", danger: true });
    await api("/admin/deploy", { body: {} });
    toast("Deploy started. The new version is live in a few minutes.");
    await loadDeploy();
  } catch (e) {
    toast(e.message);
  }
});

const WA_STATUS = { APPROVED: ["Approved", "completed"], PENDING: ["Waiting for Meta", "assigned"], REJECTED: ["Rejected", "cancelled"], PAUSED: ["Paused", "cancelled"], DISABLED: ["Disabled", "cancelled"] };

async function loadWhatsApp() {
  const w = await api("/admin/whatsapp");
  const lines = [];
  lines.push(w.sending ? "✅ Sending is set up (token and phone number ID are on the server)." : "⚠️ Not sending yet: add <code>WHATSAPP_TOKEN</code> and <code>WHATSAPP_PHONE_NUMBER_ID</code> on Render. Codes go by SMS until then.");
  if (!w.canManageTemplate) lines.push("To create the template from here, also add <code>WHATSAPP_BUSINESS_ACCOUNT_ID</code> (WhatsApp Manager → account ID) on Render.");
  if (w.error) lines.push(`⚠️ Meta said: ${esc(w.error)}`);
  if (w.account) {
    const a = w.account;
    if (a.error) lines.push(`⚠️ Couldn't read the WhatsApp account: ${esc(a.error)}`);
    else
      lines.push(
        `WhatsApp account <b>${esc(a.name ?? "")}</b>: review <code>${esc(a.account_review_status ?? "?")}</code> · verification <code>${esc(a.business_verification_status ?? "?")}</code> · ownership <code>${esc(a.ownership_type ?? "?")}</code>${a.status ? ` · status <code>${esc(a.status)}</code>` : ""}`,
      );
  }
  for (const lang of w.languages) {
    const t = w.templates.find((x) => x.language === lang);
    const [label, cls] = t ? WA_STATUS[t.status] ?? [t.status, "assigned"] : ["Not created yet", "cancelled"];
    lines.push(`Template <code>${esc(w.template)}</code> (${esc(lang)}): <span class="pill ${cls}">${label}</span>${t?.reason ? ` · ${esc(t.reason)}` : ""}`);
  }
  $("#wa-status").innerHTML = lines.map((l) => `<div>${l}</div>`).join("");
  const allThere = w.languages.every((l) => w.templates.some((t) => t.language === l));
  $("#wa-create").disabled = !w.canManageTemplate || allThere;
}

$("#wa-refresh").addEventListener("click", () => loadWhatsApp().catch((e) => toast(e.message)));
$("#wa-create").addEventListener("click", async () => {
  try {
    await sure({ title: "Create the WhatsApp login template?", message: "Meta reviews it, usually within minutes. Codes keep going by SMS until it's approved.", confirm: "Create" });
    await api("/admin/whatsapp/login-template", { body: {} });
    toast("Template sent to Meta for approval");
    await loadWhatsApp();
  } catch (e) {
    toast(e.message);
  }
});

async function loadTraffic() {
  const t = await api("/admin/traffic");
  const busy = t.load.overloaded ? '<span class="state bad">Overloaded · shedding map tiles</span>' : t.load.cpuPercent > 70 ? '<span class="state no">Busy</span>' : '<span class="state ok">Normal</span>';
  const n = (x) => Number(x).toLocaleString("en-US");
  $("#traffic").innerHTML = `
    <div class="svc"><b>Load right now</b>${busy}</div>
    <div class="svc"><b>CPU (last 10 s)</b><small class="muted">100% = one full core</small><span>${t.load.cpuPercent}%</span></div>
    <div class="svc"><b>Response delay</b><small class="muted">event loop, average · worst 1%</small><span>${t.load.lagMeanMs} ms · ${t.load.lagP99Ms} ms</span></div>
    <div class="svc"><b>Memory</b><span>${t.memoryMb} MB</span></div>
    <div class="svc"><b>Live connections</b><small class="muted">apps and dashboards, WebSocket only</small><span>${n(t.realtimeConnections)}</span></div>
    <div class="svc"><b>Scanner probes blocked</b><small class="muted">.env, .git, WordPress, PHP…</small><span>${n(t.blocked.probes)}</span></div>
    <div class="svc"><b>Bots and crawlers blocked</b><span>${n(t.blocked.bots)}</span></div>
    <div class="svc"><b>Map tiles held back under load</b><span>${n(t.blocked.shed)}</span></div>
    <h4 style="margin:14px 0 6px">Outside services</h4>
    ${(t.circuitBreakers ?? []).length === 0 ? '<p class="muted">No outside service called yet since the server started.</p>' : ""}
    ${(t.circuitBreakers ?? [])
      .map((b) => {
        const st = b.state === "closed" ? '<span class="state ok">Working</span>' : b.state === "open" ? '<span class="state bad">Paused 30 s · failing</span>' : '<span class="state no">Testing again</span>';
        return `<div class="svc"><b>${esc(b.name)}</b><small class="muted">${n(b.calls)} calls · ${n(b.failures)} failed${b.rejected ? ` · ${n(b.rejected)} skipped while paused` : ""}${b.lastError && b.failures ? ` · last error: ${esc(b.lastError)}` : ""}</small>${st}</div>`;
      })
      .join("")}
    ${t.backgroundQueue ? `<div class="svc"><b>Notifications waiting to send</b><small class="muted">${n(t.backgroundQueue.done)} sent · ${n(t.backgroundQueue.retried)} retried · ${n(t.backgroundQueue.failed)} gave up</small><span>${n(t.backgroundQueue.waiting + t.backgroundQueue.running)}</span></div>` : ""}
    ${t.database ? `<div class="svc"><b>Database connections</b><small class="muted">in use · idle · requests waiting</small><span>${n(t.database.connections - t.database.idle)} · ${n(t.database.idle)} · ${n(t.database.waiting)}</span></div>` : ""}
    ${t.cache ? `<div class="svc"><b>Price list &amp; ratings cache</b><small class="muted">answers served from memory vs. database</small><span>${n(t.cache.hits)} · ${n(t.cache.misses)}</span></div>` : ""}
    <div class="svc"><b>Rate limits shared across servers</b><small class="muted">needs Redis (REDIS_URL) when running more than one server</small>${t.sharedRateLimits ? '<span class="state ok">Yes</span>' : '<span class="state no">Single server</span>'}</div>
    <p class="muted">Counted since the server started ${when(t.since)}. It counts as overloaded when responses are delayed more than ${n(t.load.overloadLagMs)} ms (server setting LOAD_SHED_LAG_MS).</p>`;
}
$("#refresh-traffic").addEventListener("click", () => loadTraffic().catch((err) => toast(err.message)));

async function loadAdminTab() {
  loadDeploy().catch((e) => toast(e.message));
  loadTraffic().catch((e) => toast(e.message));
  loadWhatsApp().catch((e) => toast(e.message));
  const [admins, company, system, audit] = await Promise.all([api("/admin/admins"), api("/admin/settings/company"), api("/admin/system"), api("/admin/audit?limit=80")]);
  $("#admins-table").innerHTML = `<tr><th>Name</th><th>Mobile</th><th>Since</th><th></th></tr>${admins
    .map(
      (a) => `<tr><td><b>${esc(a.fullName ?? "—")}</b>${a.id === session.user.id ? ' <span class="pill confirmed">you</span>' : ""}</td><td>${esc(a.phone ?? "")}</td><td>${when(a.createdAt)}</td>
      <td>${a.id === session.user.id ? "" : `<button class="btn danger small" data-revoke="${a.id}">Remove</button>`}</td></tr>`,
    )
    .join("")}`;

  const fields = [
    ["phoneDisplay", "Mobile / WhatsApp (as shown)"],
    ["phone", "Mobile (international, e.g. +971501234567)"],
    ["landlineDisplay", "Landline (as shown)"],
    ["landline", "Landline (international)"],
    ["whatsapp", "WhatsApp link (https://wa.me/…)"],
    ["email", "Email"],
    ["website", "Website"],
    ["addressLine1", "Office address"],
    ["tagline", "Tagline"],
    ["materialsTitle", "Free materials headline (English)"],
    ["materialsNote", "Line under it (English, optional)"],
    ["materialsTitleAr", "Free materials headline (Arabic)"],
    ["materialsNoteAr", "Line under it (Arabic, optional)"],
    ["facebook", "Facebook page"],
    ["instagram", "Instagram page"],
  ];
  $("#company-form").innerHTML =
    fields.map(([k, label]) => `<label class="${k === "tagline" || k === "addressLine1" ? "full" : ""}">${label}<input name="${k}" value="${esc(company[k] ?? "")}" ${k.startsWith("materialsNote") ? "" : "required"} ${k.endsWith("Ar") ? 'dir="rtl"' : ""} /></label>`).join("") +
    '<div class="full modal-actions"><button class="btn primary">Save contacts</button></div>';

  const st = (ok) => (ok === true ? '<span class="state ok">Connected</span>' : ok === false ? '<span class="state no">Not set up</span>' : '<span class="state no">Optional</span>');
  const health = (h) => (h.ok === true ? `<span class="state ok">OK · ${h.ms} ms</span>` : h.ok === false ? `<span class="state bad">Down</span>` : '<span class="state no">Not used</span>');
  $("#system").innerHTML = `
    <div class="svc"><b>Database</b>${health(system.health.database)}</div>
    <div class="svc"><b>Redis (live tracking across servers)</b>${health(system.health.redis)}</div>
    ${system.integrations.map((i) => `<div class="svc"><b>${esc(i.name)}</b><small class="muted">${esc(i.provider)}${i.mode ? ` · ${esc(i.mode)}` : ""}</small>${st(i.connected)}</div>`).join("")}
    <div class="svc"><b>App Store / Play reviewer sign-in</b>${st(system.reviewerLogin.configured)}</div>
    <p class="muted">Environment ${esc(system.environment)} · version ${esc(system.version)} · up ${Math.round(system.uptimeSeconds / 3600)} h. Keys are set on the server (see docs/GO_LIVE.md); they are never shown here.</p>`;

  $("#audit").innerHTML = audit.map(logLine).join("") || '<p class="muted">No changes yet.</p>';
}

$("#admins-table").addEventListener("click", async (e) => {
  const btn = e.target.closest("button[data-revoke]");
  if (!btn || !(await confirmBox({ title: "Remove dashboard access?", message: "They are signed out immediately.", confirm: "Remove access", danger: true }))) return;
  api(`/admin/admins/${btn.dataset.revoke}`, { method: "DELETE" })
    .then(() => (toast("Admin access removed"), loadAdminTab()))
    .catch((err) => toast(err.message));
});
$("#add-admin").addEventListener("click", () => {
  $("#modal").classList.remove("wide");
  modal(
    `<h2>Add admin</h2>
     <p class="muted">For office managers and IT staff. They sign in to this dashboard with a code sent to this number.</p>
     <label>Full name<input name="fullName" required minlength="2" /></label>
     <label>Mobile number<input name="phone" required placeholder="050 123 4567" /></label>
     <div class="modal-actions"><button class="btn outline" value="cancel" formnovalidate>Close</button><button class="btn primary">Give access</button></div>`,
    async (form) => {
      await sure({ title: "Give dashboard access?", message: `${form.get("fullName")} will be able to see bookings, payments and customers, and change settings.`, confirm: "Give access" });
      await api("/admin/admins", { body: { fullName: form.get("fullName"), phone: form.get("phone") } });
      toast("Admin access granted");
      await loadAdminTab();
    },
  );
});
$("#company-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    await sure({ title: "Update company details?", message: "Customers see the new contacts in the app within minutes.", confirm: "Save" });
    await api("/admin/settings/company", { method: "PUT", body: Object.fromEntries(new FormData(e.target)) });
    toast("Company contacts updated");
    await loadAdminTab();
  } catch (err) {
    toast(err.message);
  }
});
$("#refresh-system").addEventListener("click", () => loadAdminTab().catch((err) => toast(err.message)));

// ------------------------------------------------------------------ payments

function renderPayments() {
  $("#payments-table").innerHTML = `<tr><th>When</th><th>Booking</th><th>Method</th><th>Amount</th><th>Refunded</th><th>Status</th><th></th></tr>${state.payments
    .map(
      (p) => `<tr><td>${when(p.createdAt)}</td><td>${esc(p.bookingReference)}</td><td>${esc(payMethod(p.method))}${p.kind === "deposit" ? " · deposit (cash booking)" : ""}${p.instalments ? ` · ${p.instalments}x` : ""}</td>
      <td>${aed(p.amountAed)}</td><td>${p.refundedAed ? aed(p.refundedAed) : "—"}</td><td><span class="pill ${p.status}">${esc(payStatus(p.status))}</span></td>
      <td class="actions-cell">${UNPAID_ATTEMPT.includes(p.status) && !p.refundedAed ? `<button class="btn outline small" data-del-payment="${p.id}">Delete</button>` : ""}</td></tr>`,
    )
    .join("") || '<tr><td colspan="7" class="muted">No payments yet. Card payments, deposits and collected cash appear here.</td></tr>'}`;
}

/** Attempts where no money was taken: the office can delete them. */
const UNPAID_ATTEMPT = ["pending", "failed", "cancelled"];

$("#payments-table").addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-del-payment]");
  if (!btn) return;
  const p = state.payments.find((x) => x.id === btn.dataset.delPayment);
  try {
    await sure({
      title: "Delete this payment attempt?",
      message: `${p ? `${p.bookingReference} · ${aed(p.amountAed)} · ${p.status}. ` : ""}No money was taken on it. It is removed from the list and the booking goes back to unpaid if it has no other payment.`,
      confirm: "Delete",
      danger: true,
    });
    await api(`/admin/payments/${btn.dataset.delPayment}`, { method: "DELETE" });
    toast("Payment attempt deleted");
    await loadAll();
  } catch (err) {
    if (err?.message) toast(err.message);
  }
});

$("#clear-attempts").addEventListener("click", async () => {
  try {
    const n = state.payments.filter((p) => UNPAID_ATTEMPT.includes(p.status)).length;
    await sure({
      title: "Clear all unpaid payment attempts?",
      message: `Deletes every pending, failed and cancelled attempt${n ? ` (${n} in this list)` : ""}. Pending attempts from the last hour stay, as a customer may be paying right now. Payments that took money are never deleted.`,
      confirm: "Clear attempts",
      danger: true,
    });
    const r = await api("/admin/payments/clear-attempts", { method: "POST", body: {} });
    toast(r.deleted ? `${r.deleted} attempt${r.deleted === 1 ? "" : "s"} deleted${r.kept ? ` · ${r.kept} kept (recent or couldn't be checked)` : ""}` : "Nothing to clear");
    await loadAll();
  } catch (err) {
    if (err?.message) toast(err.message);
  }
});

// ------------------------------------------------------------------ subscriptions

const SUB_LABEL = { pending_payment: "Awaiting payment", active: "Active", expired: "Expired", cancelled: "Cancelled" };
const subState = { plans: [], subs: [], services: [] };
const day = (iso) => (iso ? new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Dubai" }).format(new Date(iso)) : "—");

async function loadSubscriptions() {
  const status = $("#sub-filter").value;
  const [plans, subs, services] = await Promise.all([
    api("/admin/subscription-plans"),
    api(`/admin/subscriptions?limit=200${status ? `&status=${status}` : ""}`),
    subState.services.length ? subState.services : api("/catalog/services").then((r) => r.services),
  ]);
  Object.assign(subState, { plans, subs, services });
  renderSubscriptions();
}

function renderSubscriptions() {
  $("#plans-table").innerHTML = subState.plans.length
    ? `<tr><th>Plan</th><th>Service</th><th>Visits / month</th><th>Monthly</th><th>Yearly</th><th>Status</th><th></th></tr>${subState.plans
        .map(
          (p) => `<tr><td><b>${esc(p.name)}</b>${p.description ? `<div class="meta">${esc(p.description)}</div>` : ""}</td><td>${esc(p.service.name)}</td><td>${p.visitsPerMonth}</td>
          <td>${p.priceMonthlyAed ? aed(p.priceMonthlyAed) : "—"}</td><td>${p.priceYearlyAed ? aed(p.priceYearlyAed) : "—"}</td>
          <td><span class="pill ${p.active ? "completed" : "cancelled"}">${p.active ? "On sale" : "Hidden"}</span></td>
          <td><button class="btn outline small" data-plan="${p.id}">Edit</button></td></tr>`,
        )
        .join("")}`
    : `<tr><td class="empty">No plans yet. Create one with <b>+ New plan</b>; it appears in the app straight away.</td></tr>`;
  $("#subs-table").innerHTML = subState.subs.length
    ? `<tr><th>Reference</th><th>Customer</th><th>Plan</th><th>Price</th><th>Period</th><th>Visits</th><th>Status</th><th></th></tr>${subState.subs
        .map(
          (s) => `<tr><td><b>${esc(s.reference)}</b></td><td>${esc(s.customer?.fullName ?? "Customer")}<div class="meta"><a href="tel:${esc(s.customer?.phone)}">${esc(s.customer?.phone ?? "")}</a> · ${esc(s.address.area)}</div></td>
          <td>${esc(s.planName)}<div class="meta">${esc(s.service.name)} · ${esc(s.interval)}</div></td><td>${aed(s.priceAed)}</td>
          <td>${s.currentPeriodStart ? `${day(s.currentPeriodStart)} → ${day(s.currentPeriodEnd)}` : "—"}</td>
          <td>${s.visitsUsed} / ${s.visitsPerPeriod}</td><td><span class="pill sub-${s.status}">${SUB_LABEL[s.status]}</span></td>
          <td class="actions-cell">${s.canBookVisit ? `<button class="btn gold small" data-sub-visit="${s.id}">Book visit</button>` : ""}${s.canCancel ? `<button class="btn danger small" data-sub-cancel="${s.id}">Cancel</button>` : ""}</td></tr>`,
        )
        .join("")}`
    : `<tr><td class="empty">No subscribers in this list yet.</td></tr>`;
}

function planForm(plan) {
  const services = subState.services.map((s) => `<option value="${esc(s.key)}" ${plan?.service.key === s.key ? "selected" : ""}>${esc(s.name)}</option>`).join("");
  modal(
    `<h2>${plan ? "Edit plan" : "New subscription plan"}</h2>
     <p class="muted">Plans are for regular cleaning. Leave a price empty if the plan is not sold that way. Prices include VAT.</p>
     <div class="form-grid">
       <label class="full">Plan name<input name="name" required minlength="2" maxlength="80" value="${esc(plan?.name ?? "")}" placeholder="e.g. Home care weekly" /></label>
       <label class="full">Description (shown to customers)<input name="description" maxlength="500" value="${esc(plan?.description ?? "")}" placeholder="e.g. A regular clean every week by the same team" /></label>
       <label>Service<input value="Regular cleaning" disabled /><input type="hidden" name="serviceKey" value="regular" /></label>
       <label>Visits per month<input name="visitsPerMonth" type="number" min="1" max="31" required value="${plan?.visitsPerMonth ?? 4}" /></label>
       <label>Monthly price (AED)<input name="priceMonthlyAed" type="number" min="1" value="${plan?.priceMonthlyAed ?? ""}" /></label>
       <label>Yearly price (AED)<input name="priceYearlyAed" type="number" min="1" value="${plan?.priceYearlyAed ?? ""}" /></label>
       <label>Order in the app<input name="sortOrder" type="number" min="0" max="999" value="${plan?.sortOrder ?? 0}" /></label>
       <label>Status<select name="active"><option value="true" ${plan?.active !== false ? "selected" : ""}>On sale</option><option value="false" ${plan?.active === false ? "selected" : ""}>Hidden</option></select></label>
     </div>
     <div class="modal-actions"><button class="btn outline" value="cancel" formnovalidate>Close</button><button class="btn primary">${plan ? "Save plan" : "Create plan"}</button></div>`,
    async (form) => {
      const num = (k) => (form.get(k) ? Number(form.get(k)) : null);
      const body = {
        name: String(form.get("name")).trim(),
        description: String(form.get("description") || "").trim() || null,
        serviceKey: form.get("serviceKey"),
        visitsPerMonth: Number(form.get("visitsPerMonth")),
        priceMonthlyAed: num("priceMonthlyAed"),
        priceYearlyAed: num("priceYearlyAed"),
        sortOrder: Number(form.get("sortOrder") || 0),
        active: form.get("active") === "true",
      };
      await api(plan ? `/admin/subscription-plans/${plan.id}` : "/admin/subscription-plans", { method: plan ? "PATCH" : "POST", body });
      toast(plan ? "Plan saved" : "Plan created and on sale in the app");
      await loadSubscriptions();
    },
  );
}

function bookSubVisit(sub) {
  modal(
    `<h2>Book included visit · ${esc(sub.reference)}</h2>
     <p class="muted">${esc(sub.customer?.fullName ?? "Customer")} · ${esc(sub.planName)} · ${sub.visitsLeft} visit(s) left until ${day(sub.currentPeriodEnd)}</p>
     <label>Date and time<input name="at" type="datetime-local" required /></label>
     <label>Notes for the team (optional)<input name="notes" maxlength="1000" /></label>
     <div class="modal-actions"><button class="btn outline" value="cancel" formnovalidate>Close</button><button class="btn primary">Book visit</button></div>`,
    async (form) => {
      const notes = String(form.get("notes") || "").trim();
      await api(`/admin/subscriptions/${sub.id}/visits`, { body: { scheduledAt: new Date(String(form.get("at"))).toISOString(), ...(notes ? { notes } : {}) } });
      toast("Visit booked. It appears on the dispatch board.");
      await loadSubscriptions();
    },
  );
}

function cancelSub(sub) {
  modal(
    `<h2>Cancel ${esc(sub.reference)}?</h2>
     <p class="muted">The customer is notified. Paid periods are not refunded automatically: refund the period's payment from its booking if needed.</p>
     <label>Reason<input name="reason" maxlength="300" placeholder="e.g. customer moved" /></label>
     <div class="modal-actions"><button class="btn outline" value="cancel" formnovalidate>Keep</button><button class="btn danger">Cancel subscription</button></div>`,
    async (form) => {
      const reason = String(form.get("reason") || "").trim();
      await api(`/admin/subscriptions/${sub.id}/cancel`, { body: reason ? { reason } : {} });
      toast("Subscription cancelled");
      await loadSubscriptions();
    },
  );
}

$("#add-plan").addEventListener("click", () => planForm(null));
$("#sub-filter").addEventListener("change", () => loadSubscriptions().catch((e) => toast(e.message)));
$("#tab-subscriptions").addEventListener("click", (e) => {
  const t = e.target.closest("button");
  if (!t) return;
  if (t.dataset.plan) planForm(subState.plans.find((p) => p.id === t.dataset.plan));
  if (t.dataset.subVisit) bookSubVisit(subState.subs.find((s) => s.id === t.dataset.subVisit));
  if (t.dataset.subCancel) cancelSub(subState.subs.find((s) => s.id === t.dataset.subCancel));
});

// ------------------------------------------------------------------ messages (Chat with us)

const chat = { threads: [], open: null, timer: null };
const SENDER = { customer: "Customer", bot: "Automatic answer", staff: "Xtreme team" };
const clock = (iso) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Dubai" }).format(new Date(iso));

async function loadThreads() {
  chat.threads = await api("/admin/support/threads");
  const unread = chat.threads.reduce((n, t) => n + t.unread, 0);
  $("#msg-badge").textContent = unread;
  $("#msg-badge").classList.toggle("hidden", !unread);
  $("#bell-badge").textContent = unread;
  $("#bell-badge").classList.toggle("hidden", !unread);
  $("#chat-list").innerHTML = chat.threads.length
    ? chat.threads
        .map(
          (t) => `<button class="chat-item ${chat.open === t.customerId ? "active" : ""}" data-thread="${t.customerId}">
            <div class="row"><b>${esc(t.customer.fullName ?? t.customer.phone ?? "Customer")}</b>${t.unread ? `<em class="badge">${t.unread}</em>` : `<small class="muted">${clock(t.lastAt)}</small>`}</div>
            <div class="meta">${t.lastSender === "customer" ? "" : "You: "}${esc(t.lastMessage.slice(0, 80))}</div></button>`,
        )
        .join("")
    : `<p class="muted" style="padding:16px">No messages yet. When customers use “Chat with us” in the app, conversations appear here. Common questions get an automatic answer straight away.</p>`;
}

async function openThread(customerId) {
  chat.open = customerId;
  const t = await api(`/admin/support/threads/${customerId}`);
  $("#chat-head").innerHTML = `<b>${esc(t.customer?.fullName ?? "Customer")}</b> <a href="tel:${esc(t.customer?.phone)}">${esc(t.customer?.phone ?? "")}</a> ${t.customer?.email ? `<span class="muted">· ${esc(t.customer.email)}</span>` : ""}`;
  $("#chat-log").innerHTML = t.messages
    .map((m) => `<div class="bubble ${m.sender}"><small>${SENDER[m.sender]} · ${clock(m.createdAt)}</small><div>${esc(m.body).replace(/\n/g, "<br/>")}</div></div>`)
    .join("");
  $("#chat-log").scrollTop = $("#chat-log").scrollHeight;
  $("#chat-form").classList.remove("hidden");
  await loadThreads();
}

$("#chat-list").addEventListener("click", (e) => {
  const b = e.target.closest("[data-thread]");
  if (b) openThread(b.dataset.thread).catch((err) => toast(err.message));
});
$("#chat-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const body = $("#chat-input").value.trim();
  if (!body || !chat.open) return;
  act(async () => {
    await api(`/admin/support/threads/${chat.open}`, { body: { body } });
    $("#chat-input").value = "";
    await openThread(chat.open);
  });
});

// ------------------------------------------------------------------ promotions

const promoState = { list: [] };

async function loadPromotions() {
  const [list, services] = await Promise.all([
    api("/admin/promotions"),
    subState.services.length ? subState.services : api("/catalog/services").then((r) => r.services),
  ]);
  promoState.list = list;
  subState.services = services;
  renderPromotions();
}

function promoValue(p) {
  return p.kind === "percent" ? `${p.value}% off${p.maxDiscountAed ? ` (up to ${aed(p.maxDiscountAed)})` : ""}` : `${aed(p.value)} off`;
}

function promoStatus(p) {
  const now = Date.now();
  if (!p.active) return ["Paused", "cancelled"];
  if (p.endsAt && new Date(p.endsAt).getTime() <= now) return ["Ended", "cancelled"];
  if (p.startsAt && new Date(p.startsAt).getTime() > now) return ["Scheduled", "assigned"];
  if (p.usageLimit != null && p.usedCount >= p.usageLimit) return ["Used up", "cancelled"];
  return ["Live", "completed"];
}

function renderPromotions() {
  const name = (k) => subState.services.find((s) => s.key === k)?.name ?? k;
  $("#promos-table").innerHTML = promoState.list.length
    ? `<tr><th>Promotion</th><th>How it applies</th><th>Discount</th><th>Rules</th><th>Dates</th><th>Used</th><th>Status</th><th></th></tr>${promoState.list
        .map((p) => {
          const [label, cls] = promoStatus(p);
          const rules = [p.firstBookingOnly ? "First booking only" : null, p.minOrderAed ? `Min ${aed(p.minOrderAed)}` : null, p.serviceKeys?.length ? p.serviceKeys.map(name).join(", ") : "All services"].filter(Boolean);
          return `<tr><td><b>${esc(p.name)}</b></td>
            <td>${p.autoApply ? '<span class="pill confirmed">Automatic</span>' : ""}${p.code ? ` <code class="code">${esc(p.code)}</code>` : ""}</td>
            <td>${esc(promoValue(p))}</td><td class="meta">${esc(rules.join(" · "))}</td>
            <td class="meta">${p.startsAt || p.endsAt ? `${day(p.startsAt)} → ${p.endsAt ? day(p.endsAt) : "no end"}` : "Always"}</td>
            <td>${p.usedCount}${p.usageLimit ? ` / ${p.usageLimit}` : ""}</td>
            <td><span class="pill ${cls}">${label}</span>${p.announcedAt ? `<div class="meta">📣 Sent ${day(p.announcedAt)}</div>` : p.notifyCustomers ? '<div class="meta">📣 Sends when live</div>' : '<div class="meta">🔕 No announcement</div>'}</td>
            <td class="actions-cell"><button class="btn outline small" data-promo="${p.id}">Edit</button>${label === "Live" ? `<button class="btn outline small" data-promo-announce="${p.id}">Notify customers</button>` : ""}<button class="btn ${p.active ? "danger" : "gold"} small" data-promo-toggle="${p.id}">${p.active ? "Pause" : "Resume"}</button></td></tr>`;
        })
        .join("")}`
    : `<tr><td class="empty">No promotions yet. Start with <b>+ First-booking offer</b>: it applies automatically to every new customer's first payment.</td></tr>`;
}

const dateInput = (iso) => (iso ? new Date(new Date(iso).getTime() + 4 * 3_600_000).toISOString().slice(0, 16) : "");
const fromDateInput = (v) => (v ? new Date(`${v}:00+04:00`).toISOString() : null);

function promoForm(p, preset = {}) {
  const v = { name: "", code: "", kind: "percent", value: 10, autoApply: false, firstBookingOnly: false, active: true, serviceKeys: [], notifyCustomers: true, message: "", messageAr: "", ...preset, ...(p ?? {}) };
  const services = subState.services
    .map((s) => `<label class="check"><input type="checkbox" name="svc" value="${esc(s.key)}" ${v.serviceKeys?.includes(s.key) ? "checked" : ""}/> ${esc(s.name)}</label>`)
    .join("");
  modal(
    `<h2>${p ? "Edit promotion" : "New promotion"}</h2>
     <p class="muted">Each booking gets the single best discount it qualifies for. Discounts come off the online payment and show on the tax invoice.</p>
     <div class="form-grid">
       <label class="full">Name (shown to customers)<input name="name" required minlength="2" maxlength="80" value="${esc(v.name)}" placeholder="e.g. 20% off your first booking" /></label>
       <label>Type<select name="kind"><option value="percent" ${v.kind === "percent" ? "selected" : ""}>Percentage off</option><option value="fixed" ${v.kind === "fixed" ? "selected" : ""}>Fixed AED off</option></select></label>
       <label>Value (% or AED)<input name="value" type="number" min="1" max="100000" required value="${v.value}" /></label>
       <label>Applies<select name="autoApply"><option value="true" ${v.autoApply ? "selected" : ""}>Automatically</option><option value="false" ${!v.autoApply ? "selected" : ""}>Only with the code</option></select></label>
       <label>Promo code (optional for automatic)<input name="code" maxlength="24" pattern="[A-Za-z0-9_\\-]{3,24}" value="${esc(v.code ?? "")}" placeholder="e.g. WELCOME20" /></label>
       <label>Who<select name="firstBookingOnly"><option value="true" ${v.firstBookingOnly ? "selected" : ""}>First booking only</option><option value="false" ${!v.firstBookingOnly ? "selected" : ""}>Any booking</option></select></label>
       <label>Max discount AED (optional)<input name="maxDiscountAed" type="number" min="1" value="${v.maxDiscountAed ?? ""}" /></label>
       <label>Min order AED (optional)<input name="minOrderAed" type="number" min="1" value="${v.minOrderAed ?? ""}" /></label>
       <label>Total uses (optional)<input name="usageLimit" type="number" min="1" value="${v.usageLimit ?? ""}" /></label>
       <label>Starts (optional)<input name="startsAt" type="datetime-local" value="${dateInput(v.startsAt)}" /></label>
       <label>Ends (optional)<input name="endsAt" type="datetime-local" value="${dateInput(v.endsAt)}" /></label>
       <label>Status<select name="active"><option value="true" ${v.active ? "selected" : ""}>Live</option><option value="false" ${!v.active ? "selected" : ""}>Paused</option></select></label>
       <fieldset class="full services"><legend>Services (none ticked = all services)</legend>${services}</fieldset>
       <label class="check full"><input type="checkbox" name="notifyCustomers" ${v.notifyCustomers !== false ? "checked" : ""}/> Tell all customers when it goes live (app inbox, plus a phone alert for customers who turned on offers)</label>
       <label class="full">Message to customers, English (optional)<textarea name="message" maxlength="300" rows="2" placeholder="Leave empty to write it from the offer, e.g. “20% off your booking · use code EID20 · until 12 Apr. Book now in the app.”">${esc(v.message ?? "")}</textarea></label>
       <label class="full">Message to customers, Arabic (optional)<textarea name="messageAr" maxlength="300" rows="2" dir="rtl" placeholder="اتركه فارغاً ليُكتب تلقائياً من تفاصيل العرض">${esc(v.messageAr ?? "")}</textarea></label>
     </div>
     <div class="modal-actions"><button class="btn outline" value="cancel" formnovalidate>Close</button><button class="btn primary">${p ? "Save" : "Create promotion"}</button></div>`,
    async (form) => {
      const num = (k) => (form.get(k) ? Number(form.get(k)) : null);
      const body = {
        name: String(form.get("name")).trim(),
        code: String(form.get("code") || "").trim() || null,
        kind: form.get("kind"),
        value: Number(form.get("value")),
        autoApply: form.get("autoApply") === "true",
        firstBookingOnly: form.get("firstBookingOnly") === "true",
        maxDiscountAed: num("maxDiscountAed"),
        minOrderAed: num("minOrderAed"),
        usageLimit: num("usageLimit"),
        startsAt: fromDateInput(form.get("startsAt")),
        endsAt: fromDateInput(form.get("endsAt")),
        serviceKeys: form.getAll("svc"),
        active: form.get("active") === "true",
        notifyCustomers: form.get("notifyCustomers") === "on",
        message: String(form.get("message") || "").trim() || null,
        messageAr: String(form.get("messageAr") || "").trim() || null,
      };
      const willAnnounce = body.active && body.notifyCustomers && !p?.announcedAt;
      const startsLater = body.startsAt && new Date(body.startsAt).getTime() > Date.now();
      if (body.active)
        await sure({
          title: p ? "Save this promotion?" : "Start this promotion?",
          message: `It applies to customers' checkouts ${startsLater ? "from its start date" : "straight away"}.${willAnnounce ? ` All customers will be notified ${startsLater ? "when it starts" : "now"}.` : ""}`,
          confirm: p ? "Save" : "Start",
        });
      await api(p ? `/admin/promotions/${p.id}` : "/admin/promotions", { method: p ? "PATCH" : "POST", body });
      toast(p ? "Promotion saved" : "Promotion created. It applies in the app straight away.");
      await loadPromotions();
    },
  );
}

$("#add-promo").addEventListener("click", () => promoForm(null));
// Ready-made seasonal offers. Dates are a starting point (Islamic dates follow the moon): check them before saving.
const atUae = (y, m, d, h = 0) => new Date(Date.UTC(y, m - 1, d, h - 4)).toISOString();
function nextYearFor(month, day) {
  const now = new Date();
  const y = now.getFullYear();
  return new Date(y, month - 1, day) < now ? y + 1 : y;
}
function seasonPresets() {
  const nd = nextYearFor(12, 3);
  const ny = nextYearFor(1, 4);
  const wf = nextYearFor(11, 30);
  const su = nextYearFor(8, 31);
  return [
    { key: "national", label: "🇦🇪 UAE National Day (Eid Al Etihad)", name: "National Day: 25% off", code: `UAE${nd - 1971}`, value: 25, startsAt: atUae(nd, 11, 28), endsAt: atUae(nd, 12, 4), message: `Happy Eid Al Etihad! 25% off every cleaning service with code UAE${nd - 1971}. Book now in the app.`, messageAr: `عيد اتحاد سعيد! خصم 25% على جميع خدمات التنظيف بالرمز UAE${nd - 1971}. احجز الآن في التطبيق.` },
    { key: "ramadan", label: "🌙 Ramadan", name: "Ramadan Kareem: 20% off", code: "RAMADAN20", value: 20, startsAt: atUae(2027, 2, 7), endsAt: atUae(2027, 3, 9), message: "Ramadan Kareem! Get your home ready with 20% off using code RAMADAN20.", messageAr: "رمضان كريم! جهّز منزلك مع خصم 20% بالرمز RAMADAN20." },
    { key: "fitr", label: "🎉 Eid al-Fitr", name: "Eid Mubarak: 25% off", code: "EID25", value: 25, startsAt: atUae(2027, 3, 3), endsAt: atUae(2027, 3, 14), message: "Eid Mubarak! A spotless home for Eid: 25% off with code EID25.", messageAr: "عيد مبارك! منزل نظيف للعيد: خصم 25% بالرمز EID25." },
    { key: "adha", label: "🐑 Eid al-Adha", name: "Eid al-Adha: 25% off", code: "ADHA25", value: 25, startsAt: atUae(2027, 5, 10), endsAt: atUae(2027, 5, 20), message: "Eid al-Adha Mubarak! 25% off every clean with code ADHA25.", messageAr: "عيد أضحى مبارك! خصم 25% على كل تنظيف بالرمز ADHA25." },
    { key: "white", label: "🛍️ White Friday", name: "White Friday: 30% off", code: "WHITE30", value: 30, startsAt: atUae(wf, 11, 26), endsAt: atUae(wf, 12, 1), message: "White Friday deal: 30% off any cleaning service with code WHITE30. This weekend only!", messageAr: "عرض الجمعة البيضاء: خصم 30% على أي خدمة تنظيف بالرمز WHITE30. هذا الأسبوع فقط!" },
    { key: "newyear", label: "🎆 New Year", name: "New Year fresh start: 20% off", code: `NY${String(ny).slice(2)}`, value: 20, startsAt: atUae(ny - 1, 12, 26), endsAt: atUae(ny, 1, 8), message: `Start ${ny} fresh! 20% off with code NY${String(ny).slice(2)}.`, messageAr: `ابدأ ${ny} بمنزل منتعش! خصم 20% بالرمز NY${String(ny).slice(2)}.` },
    { key: "summer", label: "☀️ Summer / back to school", name: "Back to school: 15% off deep cleaning", code: "SCHOOL15", value: 15, startsAt: atUae(su, 8, 15), endsAt: atUae(su, 9, 7), serviceKeys: ["deep", "sofa", "carpet"], message: "Back from summer? 15% off deep, sofa and carpet cleaning with code SCHOOL15.", messageAr: "عدت من الصيف؟ خصم 15% على التنظيف العميق والكنب والسجاد بالرمز SCHOOL15." },
  ];
}
$("#add-season-promo").addEventListener("click", () => {
  const presets = seasonPresets();
  modal(
    `<h2>Seasonal offer</h2>
     <p class="muted">Pick a season to fill in the offer. Every customer is notified when it starts. You can change anything on the next screen. Islamic dates follow the moon sighting, so check them before saving.</p>
     <div class="form-grid"><label class="full">Season<select name="season">${presets.map((x) => `<option value="${x.key}">${esc(x.label)}</option>`).join("")}</select></label></div>
     <div class="modal-actions"><button class="btn outline" value="cancel" formnovalidate>Close</button><button class="btn primary">Next</button></div>`,
    async (form) => {
      const { key, label, ...preset } = presets.find((x) => x.key === form.get("season"));
      setTimeout(() => promoForm(null, { kind: "percent", autoApply: false, firstBookingOnly: false, maxDiscountAed: 150, ...preset }), 0);
    },
  );
});
$("#add-first-promo").addEventListener("click", () =>
  promoForm(null, { name: "Welcome: 15% off your first booking", kind: "percent", value: 15, autoApply: true, firstBookingOnly: true, maxDiscountAed: 150 }),
);
$("#tab-promotions").addEventListener("click", (e) => {
  const t = e.target.closest("button");
  if (!t) return;
  if (t.dataset.promo) promoForm(promoState.list.find((p) => p.id === t.dataset.promo));
  if (t.dataset.promoAnnounce) {
    const p = promoState.list.find((x) => x.id === t.dataset.promoAnnounce);
    act(async () => {
      await sure({ title: "Notify all customers?", message: `Everyone gets “${p.name}” in their app inbox, and customers who turned on offers get a phone alert.`, confirm: "Send" });
      const r = await api(`/admin/promotions/${p.id}/announce`, { method: "POST", body: {} });
      toast(`Sent to ${r.sent} customer${r.sent === 1 ? "" : "s"}`);
      await loadPromotions();
    });
    return;
  }
  if (t.dataset.promoToggle) {
    const p = promoState.list.find((x) => x.id === t.dataset.promoToggle);
    act(async () => {
      await sure(p.active ? { title: "Pause this promotion?", message: "Customers can no longer use it until you resume it.", confirm: "Pause" } : { title: "Resume this promotion?", message: "It applies to checkouts straight away.", confirm: "Resume" });
      await api(`/admin/promotions/${p.id}`, { method: "PATCH", body: { active: !p.active } });
      await loadPromotions();
    }, p.active ? "Promotion paused" : "Promotion live again");
  }
});

// ------------------------------------------------------------------ map

let map = null;
const markers = new Map();
function renderMap() {
  if (!map || $("#tab-map").classList.contains("hidden")) return;
  const seen = new Set();
  for (const s of state.staff) {
    if (!s.location || s.status === "off_duty") continue;
    seen.add(s.id);
    placeStaff(s.id, s.displayName, s.status, s.location.lat, s.location.lng);
  }
  for (const [id, m] of markers) if (id.startsWith("s:") && !seen.has(id.slice(2))) (map.removeLayer(m), markers.delete(id));
  for (const b of state.bookings.filter((x) => ["assigned", "en_route", "arrived", "in_progress"].includes(x.status))) {
    const key = `b:${b.id}`;
    if (!markers.has(key)) markers.set(key, L.marker([b.address.lat, b.address.lng], { title: b.reference }).addTo(map).bindPopup(`<b>${esc(b.reference)}</b><br>${esc(b.service.name)}<br>${LABEL[b.status]}`));
  }
  $("#map-list").innerHTML = state.staff
    .filter((s) => s.status !== "off_duty")
    .map((s) => `<div class="card"><div class="row"><b>${esc(s.displayName)}</b><span class="pill" style="background:${STAFF_COLOR[s.status]}22;color:${STAFF_COLOR[s.status]}">${STAFF_LABEL[s.status]}</span></div><div class="meta">${s.currentBooking ? `On ${esc(s.currentBooking.reference)}` : esc(s.teamName ?? "")}${s.location ? ` · seen ${when(s.location.at)}` : " · no location yet"}</div></div>`)
    .join("") || '<p class="muted">No staff on duty.</p>';
}
function placeStaff(id, name, status, lat, lng) {
  const key = `s:${id}`;
  const initials = name.split(" ").map((p) => p[0]).join("").slice(0, 2).toUpperCase();
  const icon = L.divIcon({ className: "", html: `<div class="staff-pin" style="background:${STAFF_COLOR[status] ?? "#16130E"}">${esc(initials)}</div>`, iconSize: [30, 30] });
  const m = markers.get(key);
  if (m) m.setLatLng([lat, lng]).setIcon(icon);
  else markers.set(key, L.marker([lat, lng], { icon, title: name }).addTo(map).bindPopup(`<b>${esc(name)}</b><br>${STAFF_LABEL[status] ?? status}`));
}

// ------------------------------------------------------------------ prices

const TYPE_LABEL = { apartment: "Apartment", villa: "Villa", office: "Office", restaurant: "Restaurant" };
let pricingData = null;

async function loadPricing() {
  pricingData = await api("/admin/pricing");
  $("#tamara-fee").value = pricingData.tamaraFeePercent;
  $("#service-fee").value = pricingData.serviceFeeAed ?? 0;
  $("#service-fee-pct").value = pricingData.serviceFeePercent ?? 0;
  $("#weekly-discount").value = pricingData.frequencyDiscountPercent?.weekly ?? 0;
  $("#biweekly-discount").value = pricingData.frequencyDiscountPercent?.biweekly ?? 0;
  $("#ref-friend").value = pricingData.referral?.friendAed ?? 20;
  $("#ref-reward").value = pricingData.referral?.rewardAed ?? 20;
  $("#pricing-services").innerHTML = pricingData.services
    .map((svc) => {
      const fixed = Object.values(pricingData.rates[svc.key] ?? {}).reduce((n, bySize) => n + Object.keys(bySize).length, 0);
      const rows = svc.propertyTypes
        .flatMap((type) =>
          (pricingData.sizes[type] ?? []).map((size) => {
            const r = pricingData.rates[svc.key]?.[type]?.[size.key];
            const f = (name, val, ph) => `<input type="number" min="0" data-svc="${svc.key}" data-type="${type}" data-size="${size.key}" data-f="${name}" value="${val ?? ""}" placeholder="${ph}" />`;
            return `<tr><td>${TYPE_LABEL[type] ?? type}</td><td>${esc(size.label)}</td>
              <td>${f("priceAed", r?.priceAed, "On quote")}</td><td>${f("minutes", r?.minutes, "e.g. 90")}</td><td>${f("cleaners", r?.cleaners, "e.g. 2")}</td></tr>`;
          }),
        )
        .join("");
      return `<details class="price-svc" ${fixed ? "open" : ""}><summary><b>${esc(svc.name)}</b><span class="muted">${fixed ? `${fixed} fixed price${fixed > 1 ? "s" : ""}` : "All on quote (free site visit)"}</span></summary>
        <table class="table price-table"><tr><th>Property</th><th>Size</th><th>Price (AED, incl. VAT)</th><th>Time on site (min)</th><th>Cleaners</th></tr>${rows}</table></details>`;
    })
    .join("");
}

$("#save-pricing").addEventListener("click", async () => {
  const rates = {};
  const cells = {};
  document.querySelectorAll("#pricing-services input").forEach((i) => {
    const k = `${i.dataset.svc}|${i.dataset.type}|${i.dataset.size}`;
    (cells[k] ??= {})[i.dataset.f] = i.value.trim();
  });
  for (const [k, v] of Object.entries(cells)) {
    if (!v.priceAed) continue; // blank price: quoted on site
    const [svc, type, size] = k.split("|");
    if (!v.minutes || !v.cleaners) return toast(`Add the time on site and number of cleaners for every fixed price (${svc}, ${type} ${size})`);
    ((rates[svc] ??= {})[type] ??= {})[size] = { priceAed: Number(v.priceAed), minutes: Number(v.minutes), cleaners: Number(v.cleaners) };
  }
  const n = (sel) => Number($(sel).value || 0);
  const body = {
    rates,
    tamaraFeePercent: n("#tamara-fee"),
    serviceFeeAed: n("#service-fee"),
    serviceFeePercent: n("#service-fee-pct"),
    frequencyDiscountPercent: { weekly: n("#weekly-discount"), biweekly: n("#biweekly-discount") },
    referral: { friendAed: n("#ref-friend"), rewardAed: n("#ref-reward") },
  };
  try {
    await sure({ title: "Save the new prices?", message: "New bookings and payments use them straight away. Bookings already made keep their price.", confirm: "Save prices" });
    await api("/admin/pricing", { method: "PUT", body });
    toast("Prices saved. New bookings use them now.");
    await loadPricing();
  } catch (e) {
    toast(e.message);
  }
});

// ------------------------------------------------------------------ tabs, realtime, start

const PAGE_SUB = {
  board: "Live jobs, teams and payments",
  map: "Where every team is right now",
  subscriptions: "Monthly and yearly cleaning contracts",
  pricing: "Fixed prices and site-visit quotes",
  promotions: "First-booking offers and promo codes",
  messages: "Customer chats: automatic answers and your replies",
  staff: "Team members, sign-in and alerts",
  suppliers: "Supplier companies and their dashboard logins",
  tickets: "Issues from staff and suppliers, lateness penalties and the start window",
  supplier: "Completed jobs, hours and ratings for this supplier's team",
  customers: "Customer accounts",
  payments: "Card payments, cash deposits and refunds",
  admin: "Access, company details and connected services",
  calls: "In-app calls between customers and teams: recordings and live listening",
};

document.querySelectorAll(".tab").forEach((t) =>
  t.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((x) => x.classList.toggle("active", x === t));
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.toggle("hidden", p.id !== `tab-${t.dataset.tab}`));
    $("#page-title").textContent = t.querySelector("span").nextSibling.textContent.trim();
    $("#page-sub").textContent = PAGE_SUB[t.dataset.tab] ?? "";
    $("#crumb").textContent = $("#page-title").textContent;
    document.body.classList.remove("drawer-open");
    document.querySelectorAll("#bottom-bar button").forEach((b) => b.classList.toggle("active", b.dataset.quick === `tab:${t.dataset.tab}`));
    window.scrollTo({ top: 0 });
    $("#kpis").classList.toggle("hidden", t.dataset.tab !== "board" || document.body.classList.contains("mode-supplier"));
    if (t.dataset.tab === "customers") loadCustomers().catch((e) => toast(e.message));
    if (t.dataset.tab === "calls") loadCalls().catch((e) => toast(e.message));
    if (t.dataset.tab === "subscriptions") loadSubscriptions().catch((e) => toast(e.message));
    if (t.dataset.tab === "pricing") loadPricing().catch((e) => toast(e.message));
    if (t.dataset.tab === "promotions") loadPromotions().catch((e) => toast(e.message));
    if (t.dataset.tab === "messages") loadThreads().catch((e) => toast(e.message));
    if (t.dataset.tab === "admin") loadAdminTab().catch((e) => toast(e.message));
    if (t.dataset.tab === "tickets") loadTicketsTab().catch((e) => toast(e.message));
    if (t.dataset.tab === "staff") loadCash().catch((e) => toast(e.message));
    if (t.dataset.tab === "suppliers") loadSuppliers().catch((e) => toast(e.message));
    if (t.dataset.tab === "supplier") loadSupplierView().catch((e) => toast(e.message));
    if (t.dataset.tab === "map") {
      if (!map) {
        map = L.map("map").setView([24.4539, 54.3773], 11);
        L.tileLayer("/v1/tiles/{z}/{x}/{y}.png", { maxZoom: 18, attribution: "© OpenStreetMap contributors" }).addTo(map);
      }
      setTimeout(() => (map.invalidateSize(), renderMap()), 50);
    }
  }),
);
$("#search").addEventListener("input", renderBoard);
$("#day").addEventListener("change", loadAll);

// ------------------------------------------------------------------ calls

const CALL_STATUS = { ringing: "Ringing", answered: "Live", ended: "Ended", missed: "Missed", declined: "Declined", cancelled: "Cancelled" };
const REC_LABEL = { recording: "Recording…", saving: "Saving…", ready: "Recorded", failed: "Recording failed" };
const dur = (s) => (s == null ? "—" : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`);
let listenRoom = null;

async function loadCalls() {
  const { mode, calls } = await api("/admin/calls?limit=150");
  $("#calls-mode").innerHTML = mode.recorded
    ? "✅ Calls run through the recorded call service: every answered call is recorded and you can listen to live calls."
    : mode.relay
      ? "⚠️ Calls run through LiveKit but recording storage isn't set up (RECORDING_S3_*): calls are not recorded yet."
      : "⚠️ Calls connect phone-to-phone: they are <b>not recorded</b> and can't be listened to. Add LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET and the RECORDING_S3_* settings on the server.";
  const live = calls.filter((c) => c.live);
  const badge = $("#calls-badge");
  badge.textContent = live.length;
  badge.classList.toggle("hidden", !live.length);
  $("#calls-live").innerHTML = live.length
    ? live
        .map(
          (c) => `<div class="card call-card"><div class="row"><b>${esc(c.reference ?? "")}</b><span class="pill in_progress">● Live ${since(c.answeredAt)}</span></div>
          <div class="meta">${esc(c.caller)} → ${esc(c.callee)}</div>
          <div class="actions"><button class="btn primary small" data-listen="${c.id}" data-title="${esc(c.reference ?? "")}" data-sub="${esc(c.caller)} ↔ ${esc(c.callee)}">🎧 Listen live</button></div></div>`,
        )
        .join("")
    : '<p class="muted">No calls in progress.</p>';
  $("#calls-table").innerHTML = `<tr><th>When</th><th>Booking</th><th>From</th><th>To</th><th>Status</th><th>Length</th><th>Recording</th></tr>${
    calls
      .map(
        (c) => `<tr><td>${when(c.createdAt)}</td><td>${esc(c.reference ?? "—")}</td><td>${esc(c.caller)}<br><small class="muted">${esc(c.callerRole)}</small></td><td>${esc(c.callee)}</td>
        <td><span class="pill ${c.live ? "in_progress" : c.status === "ended" ? "completed" : "cancelled"}">${CALL_STATUS[c.status] ?? esc(c.status ?? "")}</span></td><td>${dur(c.durationSeconds)}</td>
        <td>${c.recording ? (c.recording.status === "ready" || c.recording.status === "saving" ? `<audio controls preload="none" src="${esc(c.recording.url)}"></audio>` : `<small class="muted">${REC_LABEL[c.recording.status] ?? ""}</small>`) : '<small class="muted">Not recorded</small>'}</td></tr>`,
      )
      .join("") || '<tr><td colspan="7" class="muted">No calls yet.</td></tr>'
  }`;
}

function since(iso) {
  if (!iso) return "";
  const s = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  return dur(s);
}

$("#calls-live").addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-listen]");
  if (!btn) return;
  await listenLive(btn.dataset.listen, btn.dataset.title, btn.dataset.sub);
});

/** Joins a live call hidden and listen-only (LiveKit), playing both sides through the browser. */
async function listenLive(callId, title, sub) {
  if (!window.LivekitClient) return toast("The call player didn't load. Refresh the page.");
  await stopListening();
  try {
    const { url, token } = await api(`/admin/calls/${callId}/listen`, { body: {} });
    const room = new LivekitClient.Room({ adaptiveStream: false });
    room.on(LivekitClient.RoomEvent.TrackSubscribed, (track) => {
      if (track.kind === "audio") document.body.appendChild(track.attach());
    });
    room.on(LivekitClient.RoomEvent.Disconnected, () => {
      $("#listen-bar").classList.add("hidden");
      listenRoom = null;
      loadCalls().catch(() => undefined);
    });
    await room.connect(url, token, { autoSubscribe: true });
    await room.startAudio();
    listenRoom = room;
    $("#listen-title").textContent = `Listening to ${title}`;
    $("#listen-sub").textContent = sub;
    $("#listen-bar").classList.remove("hidden");
  } catch (err) {
    toast(err.message || "Could not join the call");
  }
}

async function stopListening() {
  if (!listenRoom) return;
  const r = listenRoom;
  listenRoom = null;
  await r.disconnect();
  document.querySelectorAll("audio[data-lk-source], body > audio").forEach((a) => a.remove());
  $("#listen-bar").classList.add("hidden");
}
$("#listen-stop").addEventListener("click", () => void stopListening());

function connectRealtime() {
  if (!window.io) return;
  const socket = io({ path: "/realtime", transports: ["websocket"], auth: (cb) => cb({ token: session?.accessToken }) });
  let pending = null;
  const reloadSoon = () => {
    clearTimeout(pending);
    pending = setTimeout(() => loadAll().catch(() => {}), 600);
  };
  const live = (on) => {
    $("#live-dot").classList.toggle("on", on);
    $("#live-chip").classList.toggle("on", on);
    $("#live-text").textContent = on ? "Live" : "Offline";
  };
  socket.on("connect", () => live(true));
  socket.on("disconnect", () => live(false));
  socket.on("connect_error", async () => {
    await refresh().catch(() => {});
  });
  socket.on("booking:created", () => {
    toast("New booking received");
    reloadSoon();
  });
  socket.on("booking:status", reloadSoon);
  // Calls start or end: refresh the Calls tab (live list and badge).
  socket.on("call:live", () => loadCalls().catch(() => undefined));
  socket.on("support:message", (p) => {
    toast("New customer message");
    loadThreads().catch(() => {});
    if (chat.open && p?.customerId === chat.open) openThread(chat.open).catch(() => {});
  });
  socket.on("staff:status", reloadSoon);
  socket.on("ticket:updated", () => {
    loadTicketBadge().catch(() => {});
    if (!$("#tab-tickets").classList.contains("hidden")) loadTickets().catch(() => {});
  });
  socket.on("staff:location", (p) => {
    const s = state.staff.find((x) => x.id === p.staffId);
    if (s) s.location = { lat: p.lat, lng: p.lng, at: p.at };
    if (map) placeStaff(p.staffId, s?.displayName ?? "Staff", p.status ?? s?.status, p.lat, p.lng);
  });
}


// ------------------------------------------------------------------ suppliers & supplier view

const sup = { list: [], id: null };

function showTab(name) {
  document.querySelector(`.tab[data-tab="${name}"]`)?.click();
}

/** Admin ⇄ supplier view. In supplier view an admin sees exactly what that supplier sees. */
function setMode(mode, supplierId) {
  const supplier = mode === "supplier";
  document.body.classList.toggle("mode-supplier", supplier);
  document.querySelectorAll("#mode-switch button").forEach((b) => b.classList.toggle("active", b.dataset.mode === mode));
  sessionStorage.setItem("xtreme.mode", mode);
  if (supplierId) {
    sup.id = supplierId;
    sessionStorage.setItem("xtreme.supplier", supplierId);
  }
  showTab(supplier ? "supplier" : "board");
}
document.querySelectorAll("#mode-switch button").forEach((b) => b.addEventListener("click", () => setMode(b.dataset.mode)));
$("#sup-back").addEventListener("click", () => setMode("admin"));

/** From / to for the chosen period, in Abu Dhabi time. */
function supPeriod() {
  const v = $("#sup-period").value;
  const now = new Date();
  const local = new Date(now.getTime() + 4 * 3600e3);
  const atMidnight = (y, m, d) => new Date(Date.UTC(y, m, d) - 4 * 3600e3);
  const y = local.getUTCFullYear();
  const m = local.getUTCMonth();
  if (v === "month") return { from: atMidnight(y, m, 1), to: atMidnight(y, m + 1, 1) };
  if (v === "last-month") return { from: atMidnight(y, m - 1, 1), to: atMidnight(y, m, 1) };
  if (v === "year") return { from: atMidnight(y, 0, 1), to: atMidnight(y + 1, 0, 1) };
  return { from: new Date(now.getTime() - Number(v) * 86400e3), to: new Date(now.getTime() + 60e3) };
}

function supQuery(extra = {}) {
  const { from, to } = supPeriod();
  const q = new URLSearchParams({ from: from.toISOString(), to: to.toISOString(), ...extra });
  if (session.user.role === "admin") q.set("supplierId", sup.id);
  return q;
}

const stars = (n) => (n == null ? '<span class="muted">—</span>' : `<span class="stars">${"★".repeat(Math.round(n))}${"☆".repeat(5 - Math.round(n))}</span> ${Number(n).toFixed(1)}`);

async function loadSupplierView() {
  if (session.user.role === "admin") {
    sup.list = await api("/admin/suppliers");
    if (!sup.list.length) {
      $("#sup-banner").textContent = "No suppliers yet. Add one in Admin → Suppliers, then link their staff to it.";
      $("#sup-banner").classList.remove("hidden");
      ["#sup-kpis", "#sup-staff", "#sup-jobs"].forEach((id) => ($(id).innerHTML = ""));
      $("#sup-pick").innerHTML = "";
      return;
    }
    if (!sup.list.some((x) => x.id === sup.id)) sup.id = sup.list[0].id;
    sessionStorage.setItem("xtreme.supplier", sup.id);
    $("#sup-pick").innerHTML = sup.list.map((x) => `<option value="${x.id}" ${x.id === sup.id ? "selected" : ""}>${esc(x.name)}${x.active ? "" : " (paused)"}</option>`).join("");
    $("#sup-banner").innerHTML = `You're seeing what <b>${esc(sup.list.find((x) => x.id === sup.id).name)}</b> sees. Nothing here can be changed.`;
    $("#sup-banner").classList.remove("hidden");
  }
  const status = $("#sup-status").value;
  const [o, staff, jobs] = await Promise.all([
    api(`/supplier/overview?${supQuery()}`),
    api(`/supplier/staff?${supQuery()}`),
    api(`/supplier/jobs?${supQuery({ limit: "300", ...(status ? { status } : {}) })}`),
  ]);
  $("#page-title").textContent = o.supplier.name;
  $("#sup-kpis").innerHTML = [
    [o.jobs.completed, "Jobs completed", "check"],
    [`${o.jobs.hoursWorked} h`, "Hours worked", "hours"],
    [o.jobs.averageRating == null ? "—" : `${o.jobs.averageRating.toFixed(1)} ★`, `Average rating (${o.jobs.ratings} reviews)`, "star"],
    [o.jobs.inProgress, "Jobs live now", "live"],
    [o.jobs.upcoming, "Upcoming jobs", "calendar"],
    [`${o.staff.active}`, `Active staff (${(o.staff.byStatus.available ?? 0) + (o.staff.byStatus.en_route ?? 0) + (o.staff.byStatus.on_job ?? 0)} on duty)`, "staff"],
  ]
    .map(([v, l, ic]) => `<div class="kpi"><i class="kpi-ico">${icon(ic, 17)}</i><b>${esc(v)}</b><span>${esc(l)}</span></div>`)
    .join("");
  $("#sup-staff").innerHTML = staff.length
    ? `<tr><th>Name</th><th>Status</th><th>Jobs completed</th><th>Hours</th><th>Rating</th><th>Last job</th></tr>${staff
        .map(
          (s) => `<tr><td><b>${esc(s.displayName)}</b><br><small class="muted">${esc(s.employeeCode)}${s.jobTitle ? ` · ${esc(s.jobTitle)}` : ""}${s.active ? "" : " · inactive"}</small></td>
          <td><span class="pill" style="background:${STAFF_COLOR[s.status]}22;color:${STAFF_COLOR[s.status]}">${esc(STAFF_LABEL[s.status] ?? s.status)}</span></td>
          <td><b>${s.completedJobs}</b></td><td>${s.hoursWorked}</td><td>${stars(s.averageRating)}${s.ratings ? ` <small class="muted">(${s.ratings})</small>` : ""}</td>
          <td>${s.lastCompletedAt ? when(s.lastCompletedAt) : '<span class="muted">—</span>'}</td></tr>`,
        )
        .join("")}`
    : '<tr><td class="muted">No staff are linked to this supplier yet. Xtreme links staff from Staff → Edit → Works for.</td></tr>';
  $("#sup-jobs").innerHTML = jobs.jobs.length
    ? `<tr><th>Job</th><th>When</th><th>Area</th><th>Team</th><th>Status</th><th>Rating</th></tr>${jobs.jobs
        .map(
          (j) => `<tr><td><b>${esc(j.reference)}</b><br><small class="muted">${esc(j.service)} · ${esc(j.propertySize)} ${esc(j.propertyType)}</small></td>
          <td>${when(j.scheduledAt)}${j.completedAt ? `<br><small class="muted">done ${when(j.completedAt)}</small>` : ""}</td>
          <td>${esc(j.area)}</td><td>${j.team.map((m) => esc(m.displayName) + (m.isLead ? " ★" : "")).join(", ")}</td>
          <td><span class="pill ${esc(j.status)}">${esc(LABEL[j.status] ?? j.status)}</span></td>
          <td>${j.rating ? stars(j.rating) : '<span class="muted">—</span>'}${j.comment ? `<br><small class="muted">“${esc(j.comment)}”</small>` : ""}</td></tr>`,
        )
        .join("")}${jobs.total > jobs.jobs.length ? `<tr><td colspan="6" class="muted">Showing ${jobs.jobs.length} of ${jobs.total}. Download the CSV for all of them.</td></tr>` : ""}`
    : '<tr><td class="muted">No jobs in this period.</td></tr>';
  sup.jobs = jobs.jobs;
  // An admin looking through a supplier's eyes sees only what the supplier raised.
  if (session.user.role === "supplier") await loadSupplierTickets();
  else $("#sup-tickets").innerHTML = '<tr><td class="muted">The supplier sees and raises their tickets here. You handle them in the Tickets tab.</td></tr>';
}
["#sup-period", "#sup-status"].forEach((id) => $(id).addEventListener("change", () => loadSupplierView().catch((e) => toast(e.message))));
$("#sup-pick").addEventListener("change", (e) => {
  sup.id = e.target.value;
  loadSupplierView().catch((err) => toast(err.message));
});
$("#sup-csv").addEventListener("click", () => {
  const status = $("#sup-status").value;
  download(`/supplier/jobs.csv?${supQuery(status ? { status } : {})}`, "supplier-jobs.csv").catch((e) => toast(e.message));
});

async function loadSuppliers() {
  sup.list = await api("/admin/suppliers");
  const keep = $("#soa-supplier").value;
  $("#soa-supplier").innerHTML = `<option value="">All suppliers (overall)</option>${sup.list.map((x) => `<option value="${x.id}">${esc(x.name)}</option>`).join("")}`;
  $("#soa-supplier").value = sup.list.some((x) => x.id === keep) ? keep : "";
  $("#suppliers-table").innerHTML = sup.list.length
    ? `<tr><th>Supplier</th><th>Contact</th><th>Active staff</th><th>Completed this month</th><th>Logins</th><th></th></tr>${sup.list
        .map(
          (x) => `<tr><td><b>${esc(x.name)}</b>${x.active ? "" : ' <span class="pill cancelled">paused</span>'}</td>
          <td>${esc(x.contactName ?? "—")}${x.contactPhone ? `<br><small class="muted">${esc(x.contactPhone)}</small>` : ""}${x.email ? `<br><small class="muted">${esc(x.email)}</small>` : ""}</td>
          <td>${x.activeStaff}</td><td>${x.completedThisMonth}</td><td>${x.logins}</td>
          <td class="actions"><button class="btn gold small" data-view-sup="${x.id}">View as supplier</button>
            <button class="btn outline small" data-account-sup="${x.id}">Rates &amp; payments</button>
            <button class="btn outline small" data-logins-sup="${x.id}">Logins</button>
            <button class="btn outline small" data-edit-sup="${x.id}">Edit</button></td></tr>`,
        )
        .join("")}`
    : '<tr><td class="muted">No suppliers yet. Add one, then link their staff from Staff → Edit → Works for.</td></tr>';
}
$("#suppliers-table").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  const find = (id) => sup.list.find((x) => x.id === id);
  if (b.dataset.viewSup) setMode("supplier", b.dataset.viewSup);
  if (b.dataset.editSup) supplierForm(find(b.dataset.editSup));
  if (b.dataset.accountSup) supplierAccount(find(b.dataset.accountSup)).catch((err) => toast(err.message));
  if (b.dataset.loginsSup) supplierLogins(find(b.dataset.loginsSup)).catch((err) => toast(err.message));
});
$("#add-supplier").addEventListener("click", () => supplierForm(null));

function supplierForm(x) {
  const v = (k) => esc(x?.[k] ?? "");
  modal(
    `<h2>${x ? `Edit ${esc(x.name)}` : "Add supplier"}</h2>
     <div class="form-grid">
       <label class="full">Company name<input name="name" required minlength="2" value="${v("name")}" placeholder="e.g. Sparkle Partners LLC" /></label>
       <label>Contact person<input name="contactName" value="${v("contactName")}" /></label>
       <label>Contact phone<input name="contactPhone" value="${v("contactPhone")}" /></label>
       <label>Email<input name="email" type="email" value="${v("email")}" /></label>
       ${x ? `<label>Status<select name="active"><option value="true" ${x.active ? "selected" : ""}>Active</option><option value="false" ${x.active ? "" : "selected"}>Paused (their logins stop working)</option></select></label>` : ""}
       <label class="full">Internal notes<textarea name="notes" rows="3">${v("notes")}</textarea></label>
     </div>
     <div class="modal-actions"><button class="btn outline" value="cancel" formnovalidate>Close</button><button class="btn primary">${x ? "Save changes" : "Add supplier"}</button></div>`,
    async (form) => {
      const body = {
        name: form.get("name"),
        contactName: form.get("contactName") || null,
        contactPhone: form.get("contactPhone") || null,
        email: form.get("email") || null,
        notes: form.get("notes") || null,
      };
      if (x) {
        const active = form.get("active") === "true";
        if (!active && x.active) await sure({ title: `Pause ${x.name}?`, message: "Their logins stop working straight away. Their staff keep working jobs as normal.", confirm: "Pause supplier", danger: true });
        await api(`/admin/suppliers/${x.id}`, { method: "PATCH", body: { ...body, active } });
        toast("Supplier saved");
      } else {
        await api("/admin/suppliers", { body });
        toast("Supplier added. Now link their staff and give them a login.");
      }
      await loadSuppliers();
    },
  );
}

async function supplierLogins(x) {
  const logins = await api(`/admin/suppliers/${x.id}/logins`);
  modal(
    `<h2>${esc(x.name)}: dashboard logins</h2>
     <p class="muted">They sign in at this same address with their mobile number and a code, and only see their own staff, jobs and ratings. They never see customers' names, numbers, exact addresses or prices.</p>
     <table class="table">${
       logins.length
         ? logins.map((l) => `<tr><td><b>${esc(l.fullName ?? "—")}</b></td><td>${esc(l.phone ?? "")}</td><td>${when(l.createdAt)}</td><td><button type="button" class="btn danger small" data-remove-login="${l.id}">Remove</button></td></tr>`).join("")
         : '<tr><td class="muted">No logins yet.</td></tr>'
     }</table>
     <h3 class="section-title">Add a login</h3>
     <div class="form-grid">
       <label>Full name<input name="fullName" required minlength="2" /></label>
       <label>Mobile number<input name="phone" required placeholder="050 123 4567" /></label>
     </div>
     <div class="modal-actions"><button class="btn outline" value="cancel" formnovalidate>Close</button><button class="btn primary">Add login</button></div>`,
    async (form) => {
      await api(`/admin/suppliers/${x.id}/logins`, { body: { fullName: form.get("fullName"), phone: form.get("phone") } });
      toast("Login added. They can sign in with their mobile number now.");
      await loadSuppliers();
    },
  );
  document.querySelectorAll("[data-remove-login]").forEach((b) =>
    b.addEventListener("click", async () => {
      try {
        await sure({ title: "Remove this login?", message: "They are signed out and can no longer open the supplier view.", confirm: "Remove", danger: true });
        await api(`/admin/suppliers/${x.id}/logins/${b.dataset.removeLogin}`, { method: "DELETE" });
        toast("Login removed");
        $("#modal").close();
        await loadSuppliers();
      } catch (e) {
        toast(e.message);
      }
    }),
  );
}


// ------------------------------------------------------------------ files (CSV, statements)

async function authedFetch(path) {
  let res = await fetch(`/v1${path}`, { headers: { Authorization: `Bearer ${session.accessToken}` } });
  if (res.status === 401) {
    await refresh();
    res = await fetch(`/v1${path}`, { headers: { Authorization: `Bearer ${session.accessToken}` } });
  }
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error?.message ?? "Couldn't download that");
  return res;
}
async function download(path, fallbackName) {
  const res = await authedFetch(path);
  const name = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? fallbackName;
  const url = URL.createObjectURL(await res.blob());
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
/** Opens the printable statement in a new tab (opened first, so pop-up blockers allow it). */
async function openStatement(path) {
  const w = window.open("", "_blank");
  try {
    const html = await (await authedFetch(path)).text();
    if (!w) throw new Error("Allow pop-ups for this site to open the statement");
    w.document.open();
    w.document.write(html);
    w.document.close();
  } catch (e) {
    w?.close();
    toast(e.message);
  }
}

// ------------------------------------------------------------------ statement of account

// Supplier view: a supplier gets their own; an admin gets the supplier they're looking at.
$("#sup-soa").addEventListener("click", () => openStatement(`/supplier/statement.html?${supQuery()}`));
$("#sup-soa-csv").addEventListener("click", () => download(`/supplier/statement.csv?${supQuery()}`, "statement.csv").catch((e) => toast(e.message)));

const isoDay = (d) => new Date(d.getTime() + 4 * 3600e3).toISOString().slice(0, 10);
function soaQuery() {
  const from = $("#soa-from").value;
  const to = $("#soa-to").value;
  if (!from || !to || from > to) throw new Error("Choose a start date on or before the end date");
  const end = new Date(Date.parse(`${to}T00:00:00Z`) + 86400e3).toISOString().slice(0, 10);
  const q = new URLSearchParams({ from: `${from}T00:00:00+04:00`, to: `${end}T00:00:00+04:00` });
  if ($("#soa-supplier").value) q.set("supplierId", $("#soa-supplier").value);
  return q;
}
function soaPreset(v) {
  const now = new Date(Date.now() + 4 * 3600e3);
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();
  const d = (yy, mm, dd) => new Date(Date.UTC(yy, mm, dd)).toISOString().slice(0, 10);
  const [from, to] =
    v === "last-month" ? [d(y, m - 1, 1), d(y, m, 0)] : v === "year" ? [d(y, 0, 1), isoDay(new Date())] : v === "last-year" ? [d(y - 1, 0, 1), d(y - 1, 11, 31)] : [d(y, m, 1), isoDay(new Date())];
  $("#soa-from").value = from;
  $("#soa-to").value = to;
}
$("#soa-preset").addEventListener("change", (e) => e.target.value && soaPreset(e.target.value));
["#soa-from", "#soa-to"].forEach((id) => $(id).addEventListener("change", () => ($("#soa-preset").value = "")));
$("#soa-view").addEventListener("click", () => {
  try {
    openStatement(`/supplier/statement.html?${soaQuery()}`);
  } catch (e) {
    toast(e.message);
  }
});
$("#soa-csv").addEventListener("click", async () => {
  try {
    await download(`/supplier/statement.csv?${soaQuery()}`, "statement.csv");
  } catch (e) {
    toast(e.message);
  }
});
soaPreset("month");

/** Rates and payments for one supplier: what the statement is built from. */
async function supplierAccount(x) {
  const acct = await api(`/admin/suppliers/${x.id}/account`);
  const today = isoDay(new Date());
  const money = (n) => `AED ${Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  modal(
    `<h2>${esc(x.name)}: rates &amp; payments</h2>
     <p class="muted">The statement of account prices each completed job at <b>staff hours × the hourly rate in force that day</b>, then takes off the payments and adjustments you record here.</p>
     <h3 class="section-title">Hourly rate (per staff member)</h3>
     <table class="table">${
       acct.rates.length
         ? `<tr><th>From</th><th>Rate</th><th></th></tr>${acct.rates.map((r) => `<tr><td>${esc(r.effectiveFrom)}</td><td><b>${money(r.hourlyRateAed)}</b> / hour</td><td class="actions-cell"><button type="button" class="btn danger small" data-del-rate="${r.id}">Remove</button></td></tr>`).join("")}`
         : '<tr><td class="muted">No rate yet: jobs count as AED 0 on the statement until you set one.</td></tr>'
     }</table>
     <div class="form-grid">
       <label>New rate (AED per hour)<input name="rate" type="number" min="0" step="0.01" placeholder="e.g. 25" /></label>
       <label>From date<input name="rateFrom" type="date" value="${acct.rates.length ? today : "2024-01-01"}" /></label>
     </div>
     <h3 class="section-title">Payments &amp; adjustments</h3>
     <table class="table">${
       acct.entries.length
         ? `<tr><th>Date</th><th>Type</th><th>Amount</th><th>Reference / note</th><th></th></tr>${acct.entries
             .map(
               (e) => `<tr><td>${esc(e.entryDate)}</td><td><span class="pill ${e.kind === "payment" ? "paid" : "awaiting"}">${e.kind === "payment" ? "Payment" : "Adjustment"}</span></td><td><b>${money(e.amountAed)}</b></td>
               <td>${esc(e.reference ?? "")}${e.note ? `<br><small class="muted">${esc(e.note)}</small>` : ""}</td><td class="actions-cell"><button type="button" class="btn danger small" data-del-entry="${e.id}">Delete</button></td></tr>`,
             )
             .join("")}`
         : '<tr><td class="muted">Nothing recorded yet.</td></tr>'
     }</table>
     <div class="form-grid">
       <label>Record<select name="kind"><option value="">Nothing</option><option value="payment">Payment to supplier</option><option value="adjustment">Adjustment (+ add / − deduct)</option></select></label>
       <label>Amount (AED)<input name="amount" type="number" step="0.01" placeholder="e.g. 1500" /></label>
       <label>Date<input name="date" type="date" value="${today}" /></label>
       <label>Reference<input name="reference" maxlength="80" placeholder="Bank transfer no., cheque no." /></label>
       <label class="full">Note<input name="note" maxlength="300" placeholder="Optional, shows on the statement" /></label>
     </div>
     <div class="modal-actions"><button class="btn outline" value="cancel" formnovalidate>Close</button><button class="btn primary">Save</button></div>`,
    async (form) => {
      let saved = false;
      if (form.get("rate") !== "") {
        await api(`/admin/suppliers/${x.id}/rates`, { body: { hourlyRateAed: Number(form.get("rate")), effectiveFrom: form.get("rateFrom") } });
        saved = true;
      }
      if (form.get("kind")) {
        const amount = Number(form.get("amount"));
        if (!amount) throw new Error("Enter the amount");
        await sure({
          title: form.get("kind") === "payment" ? `Record a payment of ${money(amount)}?` : `Record an adjustment of ${money(amount)}?`,
          message: `It shows on ${x.name}'s statement of account from ${form.get("date")}.`,
          confirm: "Record it",
        });
        await api(`/admin/suppliers/${x.id}/entries`, {
          body: { kind: form.get("kind"), amountAed: amount, entryDate: form.get("date"), reference: form.get("reference") || null, note: form.get("note") || null },
        });
        saved = true;
      }
      if (saved) toast("Saved");
    },
  );
  const reopen = () => supplierAccount(x).catch((e) => toast(e.message));
  document.querySelectorAll("[data-del-rate]").forEach((b) =>
    b.addEventListener("click", async () => {
      try {
        await sure({ title: "Remove this rate?", message: "Jobs on and after its date use the previous rate instead.", confirm: "Remove", danger: true });
        await api(`/admin/suppliers/${x.id}/rates/${b.dataset.delRate}`, { method: "DELETE" });
        $("#modal").close();
        reopen();
      } catch (e) {
        toast(e.message);
      }
    }),
  );
  document.querySelectorAll("[data-del-entry]").forEach((b) =>
    b.addEventListener("click", async () => {
      try {
        await sure({ title: "Delete this entry?", message: "It disappears from the statement of account.", confirm: "Delete", danger: true });
        await api(`/admin/suppliers/${x.id}/entries/${b.dataset.delEntry}`, { method: "DELETE" });
        $("#modal").close();
        reopen();
      } catch (e) {
        toast(e.message);
      }
    }),
  );
}

// ------------------------------------------------------------------ automatic assignment

let dispatchSettings = {};
async function loadDispatch() {
  dispatchSettings = await api("/admin/dispatch");
  showDispatch(dispatchSettings.mode);
  renderBoard();
}
function showDispatch(mode) {
  document.querySelectorAll("#auto-switch button").forEach((b) => b.classList.toggle("active", b.dataset.mode === mode));
  $("#auto-switch").dataset.mode = mode;
  $("#auto-hint").textContent = mode === "auto" ? "New paid jobs get a team automatically, shared out evenly" : "The office assigns every job";
}
document.querySelectorAll("#auto-switch button").forEach((b) =>
  b.addEventListener("click", async () => {
    const mode = b.dataset.mode;
    if ($("#auto-switch").dataset.mode === mode) return;
    try {
      await sure(
        mode === "auto"
          ? { title: "Switch to automatic assignment?", message: "Paid jobs get a team straight away, shared out evenly among staff who are free at that time. Jobs already waiting for a team are assigned now. You can still reassign any job by hand.", confirm: "Switch to Auto" }
          : { title: "Switch to manual assignment?", message: "New jobs wait in “Paid · needs team” until the office assigns them.", confirm: "Switch to Manual" },
      );
      const r = await api("/admin/dispatch", { method: "PATCH", body: { mode } });
      showDispatch(r.mode);
      toast(mode === "auto" ? `Automatic assignment on${r.assigned?.length ? ` · ${r.assigned.length} waiting job${r.assigned.length === 1 ? "" : "s"} assigned` : ""}` : "Manual assignment on");
      await loadAll();
    } catch (e) {
      toast(e.message);
    }
  }),
);


// ------------------------------------------------------------------ support tickets

const TICKET_STATUS = { open: "Open", in_progress: "In progress", resolved: "Resolved", closed: "Closed" };
const TICKET_PILL = { open: "requested", in_progress: "confirmed", resolved: "completed", closed: "unpaid" };
const PENALTY_PILL = { applied: "cancelled", under_review: "awaiting", waived: "completed" };
const PENALTY_LABEL = { applied: "Applied", under_review: "Waiting for decision", waived: "Waived" };
let ticketFilter = "open,in_progress";
let ticketCategories = null;

async function loadTicketBadge() {
  const open = await api("/tickets?status=open&limit=300");
  $("#tickets-badge").textContent = open.length;
  $("#tickets-badge").classList.toggle("hidden", !open.length);
}

function ticketRows(list, { showRaiser = true } = {}) {
  return list.length
    ? `<tr><th>Ticket</th><th>Issue</th><th>Job</th>${showRaiser ? "<th>From</th>" : ""}<th>Status</th><th>Updated</th></tr>${list
        .map(
          (x) => `<tr class="clickable" data-ticket="${x.id}"><td><b>${esc(x.reference)}</b></td>
          <td><b>${esc(x.categoryLabel)}</b>${x.customerSide ? ' <span class="pill awaiting">customer side</span>' : ""}<br><small class="muted">${esc(x.description.slice(0, 120))}</small></td>
          <td>${esc(x.bookingReference ?? "—")}</td>
          ${showRaiser ? `<td>${esc(x.raisedByName ?? "—")}<br><small class="muted">${x.raisedByRole === "supplier" ? "Supplier" : x.raisedByRole === "staff" ? "Staff" : "Office"}</small></td>` : ""}
          <td><span class="pill ${TICKET_PILL[x.status]}">${TICKET_STATUS[x.status]}</span>${x.replies ? ` <small class="muted">· ${x.replies} repl${x.replies === 1 ? "y" : "ies"}</small>` : ""}</td>
          <td>${when(x.updatedAt)}</td></tr>`,
        )
        .join("")}`
    : '<tr><td class="muted">No tickets here.</td></tr>';
}

async function loadTickets() {
  const list = await api(`/tickets?limit=300${ticketFilter ? `&status=${ticketFilter}` : ""}`);
  $("#tickets-table").innerHTML = ticketRows(list);
}
async function loadPenalties() {
  const f = $("#penalty-filter").value;
  const list = await api(`/admin/penalties${f ? `?status=${f}` : ""}`);
  $("#penalties-table").innerHTML = list.length
    ? `<tr><th>Job</th><th>Staff</th><th>Late</th><th>Amount</th><th>Status</th><th></th></tr>${list
        .map(
          (p) => `<tr><td><b>${esc(p.reference)}</b><br><small class="muted">${when(p.scheduledAt)}</small></td>
          <td>${esc(p.staffName)}${p.supplier ? `<br><small class="muted">${esc(p.supplier)}</small>` : ""}</td>
          <td>${p.minutesLate} min</td><td>AED ${p.amountAed}</td>
          <td><span class="pill ${PENALTY_PILL[p.status]}">${PENALTY_LABEL[p.status]}</span>${p.note ? `<br><small class="muted">${esc(p.note)}</small>` : ""}</td>
          <td class="actions-cell">${p.status !== "waived" ? `<button class="btn outline small" data-penalty="${p.id}" data-to="waived">Waive</button>` : ""}${p.status !== "applied" ? `<button class="btn danger small" data-penalty="${p.id}" data-to="applied">Apply</button>` : ""}</td></tr>`,
        )
        .join("")}`
    : '<tr><td class="muted">Nothing here.</td></tr>';
}
async function decidePenalty(id, to, after) {
  const note = to === "waived" ? prompt("Why is it waived? (optional, the staff member sees this)") : null;
  if (to === "waived" && note === null) return;
  if (to === "applied") await sure({ title: "Apply this penalty?", message: "It counts against the staff member and, for supplier staff, comes off the supplier's statement.", confirm: "Apply", danger: true });
  await api(`/admin/penalties/${id}`, { method: "PATCH", body: { status: to, note: note || null } });
  toast(to === "waived" ? "Penalty waived" : "Penalty applied");
  await after();
}
async function loadTicketsTab() {
  await Promise.all([loadTickets(), loadPenalties(), loadTicketBadge()]);
  const d = await api("/admin/dispatch");
  dispatchSettings = d;
  const f = $("#punctuality-form");
  f.graceMinutes.value = d.graceMinutes;
  f.latePenaltyAed.value = d.latePenaltyAed;
}
document.querySelectorAll("#ticket-seg button").forEach((b) =>
  b.addEventListener("click", () => {
    document.querySelectorAll("#ticket-seg button").forEach((x) => x.classList.toggle("active", x === b));
    ticketFilter = b.dataset.st;
    loadTickets().catch((e) => toast(e.message));
  }),
);
$("#penalty-filter").addEventListener("change", () => loadPenalties().catch((e) => toast(e.message)));
$("#penalties-table").addEventListener("click", (e) => {
  const b = e.target.closest("[data-penalty]");
  if (b) decidePenalty(b.dataset.penalty, b.dataset.to, loadPenalties).catch((err) => toast(err.message));
});
$("#punctuality-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  try {
    dispatchSettings = await api("/admin/dispatch", { method: "PATCH", body: { graceMinutes: Number(f.graceMinutes.value), latePenaltyAed: Number(f.latePenaltyAed.value) } });
    toast("Start window saved");
    renderBoard();
  } catch (err) {
    toast(err.message);
  }
});
["#tickets-table", "#sup-tickets"].forEach((id) =>
  $(id).addEventListener("click", (e) => {
    const row = e.target.closest("[data-ticket]");
    if (row) openTicket(row.dataset.ticket).catch((err) => toast(err.message));
  }),
);

/** A ticket with its conversation. The office can also change its status and decide penalties. */
async function openTicket(id) {
  const x = await api(`/tickets/${id}`);
  const office = session.user.role === "admin";
  const closed = x.status === "closed";
  modal(
    `<h2>${esc(x.reference)} · ${esc(x.categoryLabel)}</h2>
     <div class="row" style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
       <span class="pill ${TICKET_PILL[x.status]}">${TICKET_STATUS[x.status]}</span>
       ${x.customerSide ? '<span class="pill awaiting">customer side</span>' : ""}
       <span class="muted">${x.raisedByRole === "supplier" ? "Supplier" : x.raisedByRole === "staff" ? "Staff" : "Office"} · ${esc(x.raisedByName ?? "")} · ${when(x.createdAt)}</span>
     </div>
     ${x.booking ? `<div class="notice">Job <b>${esc(x.booking.reference)}</b> · ${esc(x.booking.service ?? "")}${x.booking.scheduledAt ? ` · ${when(x.booking.scheduledAt)}` : ""}${x.booking.area ? ` · ${esc(x.booking.area)}` : ""}</div>` : ""}
     <div class="chat-log">
       <div class="chat-line ${x.raisedByRole === "admin" ? "admin" : "customer"}"><small class="muted">${esc(x.raisedByName ?? "")} · ${when(x.createdAt)}</small><div>${esc(x.description)}</div></div>
       ${x.messages.map((m) => `<div class="chat-line ${m.authorRole === "admin" ? "staff" : "customer"}"><small class="muted">${esc(m.authorName)} · ${when(m.createdAt)}</small><div>${esc(m.body)}</div></div>`).join("")}
       ${x.resolution ? `<div class="chat-line admin"><small class="muted">Resolution</small><div>${esc(x.resolution)}</div></div>` : ""}
     </div>
     ${
       office && x.penalties.length
         ? `<h3 class="section-title">Lateness penalties on this job</h3><table class="table">${x.penalties
             .map(
               (p) => `<tr><td>${esc(p.staffName)}</td><td>${p.minutesLate} min late · AED ${p.amountAed}</td><td><span class="pill ${PENALTY_PILL[p.status]}">${PENALTY_LABEL[p.status]}</span></td>
               <td class="actions-cell">${p.status !== "waived" ? `<button type="button" class="btn outline small" data-penalty="${p.id}" data-to="waived">Waive</button>` : ""}${p.status !== "applied" ? `<button type="button" class="btn danger small" data-penalty="${p.id}" data-to="applied">Apply</button>` : ""}</td></tr>`,
             )
             .join("")}</table>`
         : ""
     }
     ${closed ? '<p class="muted">This ticket is closed.</p>' : `<label>Reply<textarea name="body" rows="3" placeholder="${office ? "Your answer to the staff member or supplier" : "Add an update for the support team"}"></textarea></label>`}
     ${
       office
         ? `<div class="form-grid"><label>Status<select name="status">${Object.entries(TICKET_STATUS).map(([k, v]) => `<option value="${k}" ${k === x.status ? "selected" : ""}>${v}</option>`).join("")}</select></label>
            <label>Resolution (shown to them)<input name="resolution" value="${esc(x.resolution ?? "")}" maxlength="2000" placeholder="What was done" /></label></div>`
         : ""
     }
     <div class="modal-actions"><button class="btn outline" value="cancel" formnovalidate>Close</button>${closed && !office ? "" : `<button class="btn primary">${office ? "Save" : "Send"}</button>`}</div>`,
    async (form) => {
      const body = (form.get("body") ?? "").trim();
      if (body) await api(`/tickets/${id}/messages`, { body: { body } });
      if (office) {
        const status = form.get("status");
        const resolution = (form.get("resolution") ?? "").trim();
        if (status !== x.status || resolution !== (x.resolution ?? "")) {
          await api(`/admin/tickets/${id}`, { method: "PATCH", body: { status, resolution: resolution || null } });
        }
      }
      toast("Saved");
      if (office) await Promise.all([loadTickets(), loadTicketBadge()]);
      else await loadSupplierTickets();
    },
  );
  $("#modal").classList.add("wide");
  $("#modal-body").querySelectorAll("[data-penalty]").forEach((b) =>
    b.addEventListener("click", () =>
      decidePenalty(b.dataset.penalty, b.dataset.to, async () => {
        $("#modal").close();
        await openTicket(id);
      }).catch((err) => toast(err.message)),
    ),
  );
}

async function loadSupplierTickets() {
  const list = await api("/tickets?limit=200");
  $("#sup-tickets").innerHTML = ticketRows(list, { showRaiser: true });
}
$("#sup-new-ticket").addEventListener("click", async () => {
  if (session.user.role !== "supplier") return toast("Suppliers raise tickets from their own login. You handle them in the Tickets tab.");
  ticketCategories ??= await api("/tickets/categories");
  const jobs = (sup.jobs ?? []).slice(0, 100);
  modal(
    `<h2>Raise a ticket</h2>
     <p class="muted">Tell Xtreme's support team about a problem. You'll see their reply here.</p>
     <div class="form-grid">
       <label>What is it about?<select name="category">${ticketCategories.map((c) => `<option value="${c.key}" ${c.key === "supplier_issue" ? "selected" : ""}>${esc(c.label)}</option>`).join("")}</select></label>
       <label>Job (optional)<select name="bookingId"><option value="">Not about one job</option>${jobs.map((j) => `<option value="${j.id}">${esc(j.reference)} · ${esc(j.service)} · ${when(j.scheduledAt)}</option>`).join("")}</select></label>
       <label class="full">Details<textarea name="description" rows="4" required minlength="3" maxlength="2000" placeholder="What happened and what you need"></textarea></label>
     </div>
     <div class="modal-actions"><button class="btn outline" value="cancel" formnovalidate>Cancel</button><button class="btn primary">Send to support</button></div>`,
    async (form) => {
      const t = await api("/tickets", { body: { category: form.get("category"), bookingId: form.get("bookingId") || null, description: form.get("description") } });
      toast(`Ticket ${t.reference} sent to support`);
      await loadSupplierTickets();
    },
  );
});

// ------------------------------------------------------------------ cash staff hold for Xtreme

async function loadCash() {
  const r = await api("/admin/cash");
  $("#cash-total").textContent = aed(r.totalHeldAed);
  $("#cash-table").innerHTML = r.staff.length
    ? `<tr><th>Staff</th><th>Collected</th><th>Handed over</th><th>Holds now</th><th>Last cash job</th><th></th></tr>${r.staff
        .map(
          (x) => `<tr><td><b>${esc(x.name)}</b><br><small class="muted">${esc(x.employeeCode)}${x.supplierCompany ? ` · ${esc(x.supplierCompany)}` : ""}</small></td>
          <td>${aed(x.collectedAed)}</td><td>${aed(x.handedOverAed)}</td>
          <td>${x.heldAed > 0 ? `<b class="owed">${aed(x.heldAed)}</b>` : '<span class="pill completed">settled</span>'}</td>
          <td>${x.lastCollectedAt ? when(x.lastCollectedAt) : "—"}</td>
          <td class="actions-cell"><button class="btn outline small" data-cash="${x.staffId}">Statement</button>${x.heldAed > 0 ? `<button class="btn gold small" data-handover="${x.staffId}">Record handover</button>` : ""}</td></tr>`,
        )
        .join("")}`
    : '<tr><td class="muted">No staff hold cash. When a team collects cash on a job it shows here.</td></tr>';
}

$("#cash-table").addEventListener("click", (e) => {
  const b = e.target.closest("[data-cash],[data-handover]");
  if (!b) return;
  if (b.dataset.handover) return recordHandover(b.dataset.handover);
  cashStatement(b.dataset.cash).catch((err) => toast(err.message));
});

function cashEntryRow(x) {
  return x.type === "collected"
    ? `<tr><td>${when(x.at)}</td><td>Cash from customer<br><small class="muted">${esc(x.reference)} · ${esc(x.service)}${x.area ? ` · ${esc(x.area)}` : ""}</small></td><td class="owed">+ ${aed(x.amountAed)}</td><td></td></tr>`
    : `<tr><td>${when(x.at)}</td><td>Handed to the office<br><small class="muted">received by ${esc(x.receivedBy)}${x.note ? ` · ${esc(x.note)}` : ""}</small></td><td>− ${aed(x.amountAed)}</td>
       <td class="actions-cell"><button type="button" class="btn outline small" data-undo-handover="${x.id}">Remove</button></td></tr>`;
}

async function cashStatement(staffId) {
  const a = await api(`/admin/staff/${staffId}/cash`);
  $("#modal").classList.add("wide");
  modal(
    `<h2>${esc(a.name)} · cash account</h2>
     <div class="cash-summary">
       <div><small class="muted">Collected</small><b>${aed(a.collectedAed)}</b></div>
       <div><small class="muted">Handed over</small><b>${aed(a.handedOverAed)}</b></div>
       <div class="${a.heldAed > 0 ? "owed-box" : ""}"><small class="muted">Holds for Xtreme</small><b>${aed(a.heldAed)}</b></div>
       <div><small class="muted">Jobs this month</small><b>${a.jobs.completedThisMonth} · ${a.jobs.hoursThisMonth} h</b></div>
     </div>
     <table class="table" id="cash-entries">${a.entries.length ? `<tr><th>When</th><th>What</th><th>Amount</th><th></th></tr>${a.entries.map(cashEntryRow).join("")}` : '<tr><td class="muted">No cash yet.</td></tr>'}</table>
     <div class="modal-actions"><button class="btn outline" value="cancel" formnovalidate>Close</button>${a.heldAed > 0 ? '<button class="btn gold" type="button" id="cash-handover-btn">Record handover</button>' : ""}</div>`,
    async () => {},
  );
  $("#cash-handover-btn")?.addEventListener("click", () => recordHandover(staffId, a));
  $("#cash-entries").addEventListener("click", async (e) => {
    const b = e.target.closest("[data-undo-handover]");
    if (!b) return;
    try {
      await sure({ title: "Remove this handover?", message: "Use this only if it was recorded by mistake. The amount goes back to what the staff member holds.", confirm: "Remove", danger: true });
      await api(`/admin/cash-handovers/${b.dataset.undoHandover}`, { method: "DELETE" });
      toast("Handover removed");
      await Promise.all([loadCash(), cashStatement(staffId)]);
    } catch (err) {
      if (err?.message) toast(err.message);
    }
  });
}

async function recordHandover(staffId, account) {
  const a = account ?? (await api(`/admin/staff/${staffId}/cash`));
  modal(
    `<h2>Cash handed over by ${esc(a.name)}</h2>
     <p class="muted">${esc(a.name)} holds ${aed(a.heldAed)} for Xtreme. Count the cash, then record what you received. They get a notification.</p>
     <div class="form-grid">
       <label>Amount received (AED)<input name="amount" type="number" min="0.01" step="0.01" max="${a.heldAed}" value="${a.heldAed}" required /></label>
       <label>Note (optional)<input name="note" maxlength="300" placeholder="e.g. Counted at the office" /></label>
     </div>
     <div class="modal-actions"><button class="btn outline" value="cancel" formnovalidate>Cancel</button><button class="btn primary">Record handover</button></div>`,
    async (form) => {
      const r = await api(`/admin/staff/${staffId}/cash-handovers`, { body: { amountAed: Number(form.get("amount")), note: form.get("note") || null } });
      toast(r.heldAed > 0 ? `Recorded · still holds ${aed(r.heldAed)}` : "Recorded · fully settled");
      await loadCash();
    },
  );
}

// ------------------------------------------------------------------ shell: quick actions, phone bar, drawer

function quick(action) {
  const [kind, arg] = action.split(":");
  if (kind === "tab") return showTab(arg);
  if (kind === "click") {
    const target = arg === "add-staff" ? "staff" : arg === "add-promo" ? "promotions" : null;
    if (target) showTab(target);
    return setTimeout(() => $(`#${arg}`)?.click(), 80);
  }
  if (kind === "refresh") return loadAll().then(() => toast("Up to date")).catch((e) => toast(e.message));
  if (kind === "fullscreen") return document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen?.().catch(() => {});
}
document.querySelectorAll("[data-quick]").forEach((b) => b.addEventListener("click", () => quick(b.dataset.quick)));
$("#menu-btn").addEventListener("click", () => document.body.classList.toggle("drawer-open"));
$("#scrim").addEventListener("click", () => document.body.classList.remove("drawer-open"));
$("#bell").addEventListener("click", () => showTab("messages"));
document.querySelectorAll("#day-seg button").forEach((b) =>
  b.addEventListener("click", () => {
    document.querySelectorAll("#day-seg button").forEach((x) => x.classList.toggle("active", x === b));
    $("#day").value = b.dataset.day;
    $("#day").dispatchEvent(new Event("change"));
  }),
);

// Phones show table rows as cards: each cell gets its column name as a label.
function labelTable(table) {
  let heads = [];
  for (const row of table.rows) {
    const th = [...row.children].filter((c) => c.tagName === "TH");
    if (th.length) heads = th.map((h) => h.textContent.trim());
    else [...row.children].forEach((td, i) => !td.hasAttribute("colspan") && td.setAttribute("data-label", heads[i] ?? ""));
  }
}
new MutationObserver((muts) => {
  const tables = new Set();
  for (const m of muts) {
    const t = m.target.closest?.("table.table") ?? (m.target.matches?.("table.table") ? m.target : null);
    if (t) tables.add(t);
    m.addedNodes.forEach((n) => n.querySelectorAll?.("table.table").forEach((x) => tables.add(x)));
  }
  tables.forEach(labelTable);
}).observe(document.body, { childList: true, subtree: true });

async function start() {
  $("#login").classList.add("hidden");
  $("#app").classList.remove("hidden");
  $("#me-name").textContent = session.user.fullName ?? session.user.phone;
  const who = session.user.fullName ?? session.user.phone ?? "";
  $("#me-initials").textContent = who.split(/\s+/).filter((w) => /[A-Za-z]/.test(w)).slice(0, 2).map((w) => w[0].toUpperCase()).join("") || "X";
  $("#avatar-chip").title = who;
  if (session.user.role === "supplier") {
    // Supplier logins only ever see their own team; the server enforces it too.
    document.body.classList.add("mode-supplier", "supplier-login");
    $("#me-name").textContent = `${session.user.fullName ?? session.user.phone} · Supplier`;
    showTab("supplier");
    return;
  }
  $("#mode-switch").classList.remove("hidden");
  if (sessionStorage.getItem("xtreme.mode") === "supplier") setMode("supplier", sessionStorage.getItem("xtreme.supplier"));
  await loadAll().catch((e) => toast(e.message));
  loadDispatch().catch(() => {});
  loadTicketBadge().catch(() => {});
  connectRealtime();
  loadThreads().catch(() => {});
  setInterval(() => loadAll().catch(() => {}), 60_000);
}

applyIcons();
if (session) start();
else $("#login").classList.remove("hidden");
