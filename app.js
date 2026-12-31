const SUPABASE_URL = "https://rtfdfdpitkkuwejzaowr.supabase.co";
const PUBLISHABLE_KEY = "sb_publishable_SVi_T8aSQ9nRz8Rj0Hbfuw_ddZTefGl";

const DB_NAME = "finanzas_pwa_db";
const DB_VERSION = 2;
const STORES = ["inversiones", "gastos", "ingresos"];
const OUTBOX_STORE = "outbox";
const SESSION_KEY = "finanzas_supabase_session";
const SNAPSHOTS_KEY = "finanzas_snapshots_diarios";
const FIJO_PREFIX = "FIJO|";
const CAP_INV_PREFIX = "CAPINV|";
const PROY_PREFIX = "PROY|";
const PROY_LOCAL_KEY = "finanzas_proyeccion_config_v1";

let db;
let session = null;
let selectedOwner = "Todos";
let showHistorico = false;
let proyShowDetalle = false;
let isSyncing = false;
let dolarRate = 0;
let marketPrices = {};
let dailySnapshots = [];
const state = { inversiones: [], gastos: [], ingresos: [] };

const titles = {
  inversiones: "Inversiones",
  gastos: "Gastos",
  ingresos: "Ingresos",
  proyeccion: "Proyección"
};

function fmt(amount, currency = "ARS") {
  const prefix = currency === "USD" ? "US$" : "$";
  return prefix + Number(amount || 0).toLocaleString("es-AR", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });
}

function escapeHtml(text) {
  return String(text ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function newUuid() {
  if (crypto?.randomUUID) return crypto.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function getTodayLocal() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return y + "-" + m + "-" + day;
}

function currentMonthPrefix() {
  return getTodayLocal().slice(0, 7);
}

function getPreviousPeriod(refPeriod) {
  const [yStr, mStr] = refPeriod.split("-");
  const d = new Date(Number(yStr), Number(mStr) - 2, 1);
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0");
}

function getNextPeriod(refPeriod) {
  const [yStr, mStr] = refPeriod.split("-");
  const d = new Date(Number(yStr), Number(mStr), 1);
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0");
}

function addMonthsYm(ym, offset) {
  const [yStr, mStr] = ym.split("-");
  const d = new Date(Number(yStr), Number(mStr) - 1 + offset, 1);
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0");
}

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const database = e.target.result;
      STORES.forEach((name) => {
        if (database.objectStoreNames.contains(name)) {
          const store = e.target.transaction.objectStore(name);
          if (store.keyPath !== "id") {
            database.deleteObjectStore(name);
            database.createObjectStore(name, { keyPath: "id" });
          }
        } else {
          database.createObjectStore(name, { keyPath: "id" });
        }
      });
      if (!database.objectStoreNames.contains(OUTBOX_STORE)) {
        database.createObjectStore(OUTBOX_STORE, { keyPath: "qid", autoIncrement: true });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idbGetAll(storeName) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readonly");
    const req = tx.objectStore(storeName).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

function idbPut(storeName, item) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    const req = tx.objectStore(storeName).put(item);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idbDelete(storeName, key) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    const req = tx.objectStore(storeName).delete(key);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

function idbReplaceAll(storeName, items) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    const store = tx.objectStore(storeName);
    store.clear();
    items.forEach((item) => store.put(item));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function loadSession() {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function saveSession(next) {
  session = next;
  if (next) {
    localStorage.setItem(SESSION_KEY, JSON.stringify(next));
  } else {
    localStorage.removeItem(SESSION_KEY);
  }
}

function authHeaders(extra = {}) {
  const headers = {
    apikey: PUBLISHABLE_KEY,
    ...extra
  };
  if (session?.access_token) {
    headers.Authorization = "Bearer " + session.access_token;
  }
  return headers;
}

async function signIn(email, password) {
  const res = await fetch(SUPABASE_URL + "/auth/v1/token?grant_type=password", {
    method: "POST",
    headers: {
      apikey: PUBLISHABLE_KEY,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ email, password })
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error_description || data.msg || "No se pudo iniciar sesión");
  }
  const nextSession = {
    access_token: data.access_token,
    refresh_token: data.refresh_token,
    expires_at: Math.floor(Date.now() / 1000) + Number(data.expires_in || 3600),
    user_id: data.user?.id || null,
    email: data.user?.email || email,
    hogar_id: null
  };
  saveSession(nextSession);
  nextSession.hogar_id = await fetchHogarId();
  saveSession(nextSession);
}

async function refreshSessionIfNeeded() {
  if (!session?.refresh_token) return false;
  const now = Math.floor(Date.now() / 1000);
  if (session.expires_at && session.expires_at - now > 90) return true;

  const res = await fetch(SUPABASE_URL + "/auth/v1/token?grant_type=refresh_token", {
    method: "POST",
    headers: {
      apikey: PUBLISHABLE_KEY,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ refresh_token: session.refresh_token })
  });
  if (!res.ok) {
    saveSession(null);
    return false;
  }
  const data = await res.json();
  saveSession({
    ...session,
    access_token: data.access_token,
    refresh_token: data.refresh_token || session.refresh_token,
    expires_at: Math.floor(Date.now() / 1000) + Number(data.expires_in || 3600),
    user_id: data.user?.id || session.user_id,
    email: data.user?.email || session.email
  });
  return true;
}

async function fetchHogarId() {
  const res = await fetch(SUPABASE_URL + "/rest/v1/miembros_hogar?select=hogar_id&limit=1", {
    headers: authHeaders()
  });
  if (!res.ok) {
    throw new Error("Error " + res.status + " al leer miembros_hogar");
  }
  const rows = await res.json();
  if (!rows.length) {
    throw new Error("Este usuario no tiene hogar_id asignado en miembros_hogar");
  }
  return rows[0].hogar_id;
}

async function fetchDolar() {
  const tipo = document.getElementById("dolarTipo")?.value || "mep";
  const casa = tipo === "mep" ? "bolsa" : tipo;
  const url = "https://" + "dolarapi.com" + "/v1/dolares/" + casa;
  const infoEl = document.getElementById("dolarInfo");
  try {
    const res = await fetch(url);
    const data = await res.json();
    dolarRate = data.venta != null ? Number(data.venta) : 0;
    if (infoEl) infoEl.textContent = "Dólar " + tipo.toUpperCase() + ": " + fmt(dolarRate, "ARS");
  } catch {
    if (infoEl) infoEl.textContent = "Dólar: sin conexión";
  }
  renderInversiones();
  renderProyeccion();
}

async function fetchMarketPrices() {
  const base = "https://" + "data912.com";
  const feeds = [
    { path: "/live/arg_notes", factor: 0.01 },
    { path: "/live/arg_bonds", factor: 0.01 },
    { path: "/live/arg_cedears", factor: 1 },
    { path: "/live/arg_stocks", factor: 1 },
    { path: "/live/arg_corp", factor: 0.01 }
  ];
  const next = {};
  const meta = {};

  for (const f of feeds) {
    try {
      const res = await fetch(base + f.path);
      const rows = await res.json();
      if (!Array.isArray(rows)) continue;

      const bestInFeed = {};
      rows.forEach((r) => {
        const key = String(r.symbol || r.ticker || "").trim().toUpperCase();
        if (!key || next[key] != null) return;

        const c = Number(r.c || 0);
        const bid = Number(r.px_bid || 0);
        const ask = Number(r.px_ask || 0);
        const mid = bid > 0 && ask > 0 ? (bid + ask) / 2 : 0;
        const rawPx = c > 0 ? c : (mid > 0 ? mid : (bid > 0 ? bid : ask));
        if (rawPx <= 0) return;

        const score = Number(r.v || 0) + Number(r.q_op || 0) * 1000 + (c > 0 ? 1 : 0);
        if (!bestInFeed[key] || score > bestInFeed[key].score) {
          bestInFeed[key] = { px: rawPx * f.factor, score, raw: r };
        }
      });

      Object.entries(bestInFeed).forEach(([key, entry]) => {
        next[key] = entry.px;
        meta[key] = { feed: f.path, raw: entry.raw };
      });
    } catch {
      continue;
    }
  }

  marketPrices = next;
  window.marketMeta = meta;
  renderInversiones();
}

function getLiveValue(row) {
  const qty = Number(row.valor_actual || 0);
  const rawTicker = String(row.activo || "").trim().toUpperCase().split(/\s+/).pop();
  const aliases = {
    BP0D7: "BPOD7"
  };
  const ticker = aliases[rawTicker] || rawTicker;
  const px = marketPrices[ticker] || 0;
  return qty * px;
}

function normalizeRecord(storeName, row) {
  if (storeName === "inversiones") {
    return {
      id: row.id || newUuid(),
      hogar_id: row.hogar_id || session?.hogar_id || null,
      activo: row.activo,
      titular: row.titular,
      moneda: row.moneda || "ARS",
      invertido: Number(row.invertido || 0),
      valor_actual: Number(row.valor_actual ?? row.valorActual ?? 0),
      fecha_compra: row.fecha_compra || getTodayLocal(),
      tipo_inversion: row.tipo_inversion || "Acciones Cedear",
      tasa_cerrada: row.tasa_cerrada != null && row.tasa_cerrada !== "" ? Number(row.tasa_cerrada) : null,
      en_historico: Boolean(row.en_historico),
      fecha_cierre: row.fecha_cierre || null,
      valor_cierre: row.valor_cierre != null && row.valor_cierre !== "" ? Number(row.valor_cierre) : null
    };
  }
  return {
    id: row.id || newUuid(),
    hogar_id: row.hogar_id || session?.hogar_id || null,
    descripcion: row.descripcion,
    categoria: row.categoria,
    monto: Number(row.monto || 0),
    fecha: row.fecha
  };
}
async function enqueueOp(op) {
  await idbPut(OUTBOX_STORE, {
    ...op,
    created_at: new Date().toISOString()
  });
}

async function flushOutbox() {
  if (!session || !navigator.onLine) return;
  const ok = await refreshSessionIfNeeded();
  if (!ok) return;
  if (!session.hogar_id) {
    session.hogar_id = await fetchHogarId();
    saveSession(session);
  }

  const pending = await idbGetAll(OUTBOX_STORE);
  pending.sort((a, b) => a.qid - b.qid);

  for (const job of pending) {
    if (job.action === "upsert") {
      const payload = normalizeRecord(job.table, {
        ...job.payload,
        hogar_id: job.payload.hogar_id || session.hogar_id
      });
      if (job.table === "ingresos" && Number(payload.monto) <= 0) {
        payload.monto = 0.01;
      }
      const res = await fetch(SUPABASE_URL + "/rest/v1/" + job.table + "?on_conflict=id", {
        method: "POST",
        headers: authHeaders({
          "Content-Type": "application/json",
          Prefer: "resolution=merge-duplicates,return=minimal"
        }),
        body: JSON.stringify(payload)
      });
      if (!res.ok) {
        const errBody = await res.text().catch(() => "");
        if (res.status >= 400 && res.status < 500 && res.status !== 401 && res.status !== 429) {
          throw new Error("HTTP " + res.status + " en " + job.table + (errBody ? ": " + errBody : ""));
        }
        return;
      }
      await idbDelete(OUTBOX_STORE, job.qid);
    } else if (job.action === "delete") {
      const res = await fetch(
        SUPABASE_URL + "/rest/v1/" + job.table + "?id=eq." + encodeURIComponent(job.id),
        {
          method: "DELETE",
          headers: authHeaders({ Prefer: "return=minimal" })
        }
      );
      if (!res.ok) {
        const errBody = await res.text().catch(() => "");
        if (res.status >= 400 && res.status < 500 && res.status !== 401 && res.status !== 429) {
          throw new Error("HTTP " + res.status + " al borrar en " + job.table + (errBody ? ": " + errBody : ""));
        }
        return;
      }
      await idbDelete(OUTBOX_STORE, job.qid);
    }
  }
}

async function syncNow(statusMsg = "") {
  if (isSyncing) return;
  isSyncing = true;
  updateAuthUI(statusMsg || "Sincronizando...");
  try {
    if (!session || !navigator.onLine) {
      updateAuthUI(navigator.onLine ? "Sin sesión (modo local)" : "Sin conexión (cola offline activa)");
      return;
    }
    const ok = await refreshSessionIfNeeded();
    if (!ok) {
      updateAuthUI("Sesión vencida: volvé a ingresar");
      return;
    }
    await flushOutbox();
    for (const table of STORES) {
      const res = await fetch(SUPABASE_URL + "/rest/v1/" + table + "?select=*", {
        headers: authHeaders()
      });
      if (!res.ok) throw new Error("HTTP " + res.status + " al consultar " + table);
      const rows = await res.json();
      await idbReplaceAll(table, rows.map((r) => normalizeRecord(table, r)));
    }
    await reloadLocalAndRender();
    const pendingCount = (await idbGetAll(OUTBOX_STORE)).length;
    updateAuthUI(
      pendingCount > 0
        ? "Conectado · " + pendingCount + " cambio(s) pendiente(s)"
        : "Sincronizado (" + new Date().toLocaleTimeString("es-AR", { hour: "2-digit", minute: "2-digit" }) + ")"
    );
  } catch (err) {
    updateAuthUI("Error: " + err.message);
  } finally {
    isSyncing = false;
  }
}

function mountAuthCard() {
  if (document.getElementById("supabaseAuthCard")) return;
  const header = document.querySelector("header");
  if (!header) return;
  const card = document.createElement("div");
  card.id = "supabaseAuthCard";
  card.className = "card";
  header.insertAdjacentElement("afterend", card);
}

async function updateAuthUI(statusText = "") {
  mountAuthCard();
  const card = document.getElementById("supabaseAuthCard");
  if (!card) return;
  const pendingCount = db ? (await idbGetAll(OUTBOX_STORE)).length : 0;

  if (!session) {
    card.innerHTML = "<div style=\"display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;\">"
      + "<strong>Sincronización Supabase</strong>"
      + "<span class=\"item-meta\">" + escapeHtml(statusText || "Pendientes: " + pendingCount) + "</span>"
      + "</div>"
      + "<form id=\"supaLoginForm\">"
      + "<input id=\"supaEmail\" type=\"email\" autocomplete=\"username\" placeholder=\"Email de Supabase Auth\" required />"
      + "<input id=\"supaPass\" type=\"password\" autocomplete=\"current-password\" placeholder=\"Contraseña\" required />"
      + "<button type=\"submit\">Entrar y sincronizar</button>"
      + "</form>";
    document.getElementById("supaLoginForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const email = document.getElementById("supaEmail").value.trim();
      const pass = document.getElementById("supaPass").value;
      try {
        updateAuthUI("Iniciando sesión...");
        await signIn(email, pass);
        await syncNow("Sesión iniciada, sincronizando...");
      } catch (err) {
        updateAuthUI(err.message);
      }
    });
    return;
  }

  card.innerHTML = "<div style=\"display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;\">"
    + "<div>"
    + "<strong>" + escapeHtml(session.email) + "</strong>"
    + "<div class=\"item-meta\">" + escapeHtml(statusText || "Sesión activa") + " · Cola offline: " + pendingCount + "</div>"
    + "</div>"
    + "<div class=\"backup-btns\">"
    + "<button type=\"button\" class=\"btn-small\" id=\"supaSyncBtn\">Sincronizar</button>"
    + "<button type=\"button\" class=\"btn-small\" id=\"supaLogoutBtn\">Salir</button>"
    + "</div></div>";
  document.getElementById("supaSyncBtn").addEventListener("click", () => syncNow());
  document.getElementById("supaLogoutBtn").addEventListener("click", () => {
    saveSession(null);
    updateAuthUI("Sesión cerrada");
  });
}

async function reloadLocalAndRender() {
  for (const name of STORES) {
    state[name] = await idbGetAll(name);
  }
  renderAll();
}

async function createRecord(storeName, rawData) {
  const record = normalizeRecord(storeName, {
    ...rawData,
    id: newUuid(),
    hogar_id: session?.hogar_id || null
  });
  await idbPut(storeName, record);
  await enqueueOp({ action: "upsert", table: storeName, payload: record });
  await reloadLocalAndRender();
  if (session && navigator.onLine) {
    await syncNow();
  } else {
    updateAuthUI("Guardado en cola offline");
  }
}

async function removeRecord(storeName, id) {
  await idbDelete(storeName, id);
  await enqueueOp({ action: "delete", table: storeName, id });
  await reloadLocalAndRender();
  if (session && navigator.onLine) {
    await syncNow();
  } else {
    updateAuthUI("Eliminación en cola offline");
  }
}

function calcDias(fechaStr, fechaFin) {
  if (!fechaStr) return 1;
  const d0 = new Date(fechaStr + "T00:00:00");
  const d1 = fechaFin
    ? new Date(fechaFin + "T00:00:00")
    : (() => {
        const hoy = new Date();
        return new Date(hoy.getFullYear(), hoy.getMonth(), hoy.getDate());
      })();
  const diff = Math.floor((d1 - d0) / 86400000);
  return diff > 0 ? diff : 1;
}

function isRentaFija(tipo) {
  return String(tipo || "").toLowerCase().includes("bono");
}

function calcMetricas(row, capitalPorTitular) {
  const compra = Number(row.invertido || 0);
  const actual = row.en_historico && row.valor_cierre != null
    ? Number(row.valor_cierre)
    : getLiveValue(row);
  const ganancia = actual - compra;
  const dias = calcDias(row.fecha_compra, row.fecha_cierre);
  const rf = isRentaFija(row.tipo_inversion);
  const tna = rf && row.tasa_cerrada != null
    ? Number(row.tasa_cerrada)
    : (compra > 0 ? ((ganancia / compra) / dias) * 365 * 100 : 0);
  const capTitular = capitalPorTitular[row.titular] || 0;
  const porcCap = capTitular > 0 ? (compra / capTitular) * 100 : 0;
  const tnaSobreCap = tna * (porcCap / 100);
  return { compra, actual, ganancia, dias, tna, porcCap, tnaSobreCap };
}

async function cerrarOperacion(id) {
  const row = state.inversiones.find((x) => x.id === id);
  if (!row) return;
  const sugerido = getLiveValue(row);
  const input = prompt(
    "Monto final cobrado (venta o vencimiento):",
    sugerido > 0 ? sugerido.toFixed(2) : String(row.invertido || 0)
  );
  if (input === null) return;
  const valorCierre = Number(input);
  if (Number.isNaN(valorCierre) || valorCierre < 0) return;

  const updated = {
    ...row,
    en_historico: true,
    fecha_cierre: getTodayLocal(),
    valor_cierre: valorCierre
  };
  await idbPut("inversiones", updated);
  await enqueueOp({ action: "upsert", table: "inversiones", payload: updated });
  await reloadLocalAndRender();
  if (session && navigator.onLine) {
    await syncNow();
  } else {
    updateAuthUI("Cierre guardado en cola offline");
  }
}

function renderInversiones() {
  const activas = state.inversiones.filter((x) => !x.en_historico);
  const historicas = state.inversiones.filter((x) => x.en_historico);
  const list = activas;
  const baseList = showHistorico ? historicas : activas;

  const histBtn = document.getElementById("toggleHistoricoBtn");
  const carteraTitle = document.getElementById("carteraTitle");
  if (histBtn) {
    histBtn.textContent = showHistorico
      ? "Ver activas (" + activas.length + ")"
      : "Ver históricos (" + historicas.length + ")";
    histBtn.onclick = () => {
      showHistorico = !showHistorico;
      renderInversiones();
    };
  }
  if (carteraTitle) {
    carteraTitle.textContent = showHistorico ? "Histórico de operaciones" : "Cartera";
  }

  const summaryOwners = ["Todos", ...new Set(list.map((x) => x.titular))];
  const summarySelect = document.getElementById("resumenTitularFilter");
  const prevSummaryOwner = summarySelect?.value || "Todos";
  const summaryOwner = summaryOwners.includes(prevSummaryOwner) ? prevSummaryOwner : "Todos";

  if (summarySelect) {
    summarySelect.innerHTML = summaryOwners
      .map((o) => "<option value=\"" + escapeHtml(o) + "\">" + escapeHtml(o) + "</option>")
      .join("");
    summarySelect.value = summaryOwner;
    summarySelect.onchange = () => renderInversiones();
  }

  const summaryRows = summaryOwner === "Todos"
    ? list
    : list.filter((x) => x.titular === summaryOwner);

  const capital = summaryRows.reduce((acc, x) => acc + Number(x.invertido), 0);
  const capitalUsd = dolarRate > 0 ? capital / dolarRate : 0;
  const actual = summaryRows.reduce((acc, x) => acc + getLiveValue(x), 0);
  const diff = actual - capital;
  const pct = capital > 0 ? (diff / capital) * 100 : 0;

  document.getElementById("invCapital").textContent = fmt(capital, "ARS");
  document.getElementById("invCapitalUsd").textContent = fmt(capitalUsd, "USD");
  document.getElementById("invActual").textContent = fmt(actual, "ARS");
  const resEl = document.getElementById("invResultado");
  resEl.textContent = (diff >= 0 ? "+" : "") + fmt(diff, "ARS") + " (" + pct.toFixed(1) + "%)";
  resEl.className = "stat-value " + (diff >= 0 ? "pos" : "neg");

  const tableOwners = ["Todos", ...new Set(baseList.map((x) => x.titular))];
  if (!tableOwners.includes(selectedOwner)) selectedOwner = "Todos";

  const filtered = selectedOwner === "Todos"
    ? baseList
    : baseList.filter((x) => x.titular === selectedOwner);

  const totalAll = list.reduce((acc, x) => acc + getLiveValue(x), 0);
  const byOwner = {};
  list.forEach((x) => {
    byOwner[x.titular] = (byOwner[x.titular] || 0) + getLiveValue(x);
  });

  const ownerSummary = document.getElementById("ownerSummary");
  const ownerEntries = Object.entries(byOwner).sort((a, b) => b[1] - a[1]);
  ownerSummary.innerHTML = ownerEntries.length
    ? ownerEntries.map(([titular, monto]) => {
        const share = totalAll > 0 ? (monto / totalAll) * 100 : 0;
        return "<div class=\"owner-row\">"
          + "<div class=\"owner-head\"><strong>" + escapeHtml(titular) + "</strong>"
          + "<span>" + fmt(monto) + " (" + share.toFixed(1) + "%)</span></div>"
          + "<div class=\"bar-bg\"><div class=\"bar-fill\" style=\"width:" + share.toFixed(1) + "%\"></div></div>"
          + "</div>";
      }).join("")
    : "<p class=\"empty\">Sin inversiones cargadas.</p>";

  const filtersEl = document.getElementById("ownerFilters");
  filtersEl.innerHTML = tableOwners.map((o) => (
    "<button type=\"button\" class=\"chip " + (o === selectedOwner ? "active" : "") + "\" data-owner=\"" + escapeHtml(o) + "\">"
    + escapeHtml(o) + "</button>"
  )).join("");

  filtersEl.querySelectorAll(".chip").forEach((btn) => {
    btn.addEventListener("click", () => {
      selectedOwner = btn.dataset.owner;
      renderInversiones();
    });
  });

  const capitalPorTitular = {};
  baseList.forEach((x) => {
    capitalPorTitular[x.titular] = (capitalPorTitular[x.titular] || 0) + Number(x.invertido || 0);
  });

  const listEl = document.getElementById("invList");
  if (filtered.length) {
    const rowsHtml = filtered.map((x) => {
      const m = calcMetricas(x, capitalPorTitular);
      const cls = m.ganancia >= 0 ? "pos" : "neg";
      const accionesHtml = (!x.en_historico
        ? "<button type=\"button\" class=\"del-btn hist-btn\" style=\"margin-right:8px;\" data-id=\"" + escapeHtml(x.id) + "\">A histórico</button>"
        : "")
        + "<button type=\"button\" class=\"del-btn\" data-store=\"inversiones\" data-id=\"" + escapeHtml(x.id) + "\">Eliminar</button>";

      return "<tr>"
        + "<td>" + escapeHtml(x.titular) + "</td>"
        + "<td><strong>" + escapeHtml(x.activo) + "</strong></td>"
        + "<td>" + escapeHtml(x.fecha_compra || "") + "</td>"
        + "<td>" + fmt(m.compra, x.moneda) + "</td>"
        + "<td>" + fmt(m.actual, x.moneda) + "</td>"
        + "<td class=\"" + cls + "\">" + (m.ganancia >= 0 ? "+" : "") + fmt(m.ganancia, x.moneda) + "</td>"
        + "<td>" + m.tna.toFixed(2) + "% (" + m.dias + "d)</td>"
        + "<td>" + m.porcCap.toFixed(2) + "%</td>"
        + "<td>" + m.tnaSobreCap.toFixed(2) + "%</td>"
        + "<td>" + escapeHtml(x.tipo_inversion || "") + "</td>"
        + "<td>" + accionesHtml + "</td>"
        + "</tr>";
    }).join("");

    listEl.innerHTML = "<table style=\"width:100%;border-collapse:collapse;font-size:0.76rem;white-space:nowrap;\">"
      + "<thead><tr>"
      + "<th style=\"text-align:left;padding:6px;\">Titular</th>"
      + "<th style=\"text-align:left;padding:6px;\">Título</th>"
      + "<th style=\"text-align:left;padding:6px;\">Fecha compra</th>"
      + "<th style=\"text-align:right;padding:6px;\">Valor compra</th>"
      + "<th style=\"text-align:right;padding:6px;\">" + (showHistorico ? "Valor cierre" : "Valor actual") + "</th>"
      + "<th style=\"text-align:right;padding:6px;\">Ganancia</th>"
      + "<th style=\"text-align:right;padding:6px;\">TNA</th>"
      + "<th style=\"text-align:right;padding:6px;\">% cap. titular</th>"
      + "<th style=\"text-align:right;padding:6px;\">TNA s/ cap.</th>"
      + "<th style=\"text-align:left;padding:6px;\">Tipo</th>"
      + "<th></th>"
      + "</tr></thead><tbody>" + rowsHtml + "</tbody></table>";
  } else {
    listEl.innerHTML = showHistorico
      ? "<p class=\"empty\">No hay operaciones en histórico.</p>"
      : "<p class=\"empty\">No hay inversiones para mostrar.</p>";
  }

  const capitalActivasPorTitular = {};
  list.forEach((x) => {
    capitalActivasPorTitular[x.titular] = (capitalActivasPorTitular[x.titular] || 0) + Number(x.invertido || 0);
  });

  const avgByOwner = {};
  list.forEach((x) => {
    const m = calcMetricas(x, capitalActivasPorTitular);
    avgByOwner[x.titular] = (avgByOwner[x.titular] || 0) + m.tnaSobreCap;
  });
  const avgEl = document.getElementById("ownerAvgTna");
  if (avgEl) {
    const avgEntries = Object.entries(avgByOwner).sort((a, b) => b[1] - a[1]);
    avgEl.innerHTML = avgEntries.length
      ? avgEntries.map(([titular, tasa]) => (
          "<div class=\"item\"><strong>" + escapeHtml(titular) + "</strong>"
          + "<span class=\"" + (tasa >= 0 ? "pos" : "neg") + "\"><strong>" + tasa.toFixed(2) + "% TNA</strong></span></div>"
        )).join("")
      : "<p class=\"empty\">Sin inversiones cargadas.</p>";
  }
}
function loadSnapshotsLocal() {
  try {
    const raw = localStorage.getItem(SNAPSHOTS_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

function saveSnapshotsLocal(rows) {
  dailySnapshots = rows;
  localStorage.setItem(SNAPSHOTS_KEY, JSON.stringify(rows));
}

async function fetchSnapshotsRemote() {
  if (!session || !navigator.onLine) {
    dailySnapshots = loadSnapshotsLocal();
    renderEvolucionChart();
    return;
  }
  const ok = await refreshSessionIfNeeded();
  if (!ok) return;
  const res = await fetch(
    SUPABASE_URL + "/rest/v1/snapshots_diarios?select=*&order=fecha.asc",
    { headers: authHeaders() }
  );
  if (!res.ok) return;
  const rows = await res.json();
  saveSnapshotsLocal(Array.isArray(rows) ? rows : []);
  renderEvolucionChart();
}

async function captureDailySnapshot() {
  const activas = state.inversiones.filter((x) => !x.en_historico);
  if (!activas.length || dolarRate <= 0) return;

  const fecha = getTodayLocal();
  const titulares = ["Todos", ...new Set(activas.map((x) => x.titular))];
  const local = loadSnapshotsLocal();
  const nuevas = [];

  for (const titular of titulares) {
    const rows = titular === "Todos"
      ? activas
      : activas.filter((x) => x.titular === titular);
    const capitalArs = rows.reduce((acc, x) => acc + Number(x.invertido || 0), 0);
    const valorArs = rows.reduce((acc, x) => acc + getLiveValue(x), 0);
    if (valorArs <= 0) continue;

    const snap = {
      hogar_id: session?.hogar_id || null,
      fecha,
      titular,
      capital_ars: Number(capitalArs.toFixed(2)),
      valor_ars: Number(valorArs.toFixed(2)),
      valor_usd: Number((valorArs / dolarRate).toFixed(2)),
      dolar_venta: Number(dolarRate.toFixed(4))
    };
    nuevas.push(snap);

    const idx = local.findIndex((s) => s.fecha === fecha && s.titular === titular);
    if (idx >= 0) {
      local[idx] = snap;
    } else {
      local.push(snap);
    }
  }

  local.sort((a, b) => a.fecha.localeCompare(b.fecha));
  saveSnapshotsLocal(local);

  if (session && session.hogar_id && navigator.onLine && nuevas.length) {
    const ok = await refreshSessionIfNeeded();
    if (ok) {
      await fetch(
        SUPABASE_URL + "/rest/v1/snapshots_diarios?on_conflict=hogar_id,fecha,titular",
        {
          method: "POST",
          headers: authHeaders({
            "Content-Type": "application/json",
            Prefer: "resolution=merge-duplicates,return=minimal"
          }),
          body: JSON.stringify(nuevas)
        }
      );
    }
  }
  renderEvolucionChart();
}

function renderEvolucionChart() {
  const box = document.getElementById("evolucionChart");
  if (!box) return;

  const moneda = document.getElementById("chartMoneda")?.value || "ARS";
  const titular = document.getElementById("resumenTitularFilter")?.value || "Todos";
  const serie = dailySnapshots
    .filter((s) => s.titular === titular)
    .sort((a, b) => a.fecha.localeCompare(b.fecha));

  if (!serie.length) {
    box.innerHTML = "<p class=\"empty\">Sin fotos diarias para " + escapeHtml(titular) + ".</p>";
    return;
  }

  const values = serie.map((s) => Number(moneda === "USD" ? s.valor_usd : s.valor_ars));
  const minVal = Math.min(...values);
  const maxVal = Math.max(...values);
  const span = maxVal - minVal || 1;

  const w = 320;
  const h = 140;
  const padX = 16;
  const padY = 18;
  const usableW = w - padX * 2;
  const usableH = h - padY * 2;

  const coords = serie.map((s, i) => {
    const x = serie.length === 1 ? w / 2 : padX + (i / (serie.length - 1)) * usableW;
    const y = padY + usableH - ((values[i] - minVal) / span) * usableH;
    return { x, y, fecha: s.fecha, val: values[i] };
  });

  const polyline = coords.map((c) => c.x.toFixed(1) + "," + c.y.toFixed(1)).join(" ");
  const dots = coords
    .map((c) => "<circle cx=\"" + c.x.toFixed(1) + "\" cy=\"" + c.y.toFixed(1) + "\" r=\"3.5\" fill=\"#38bdf8\" />")
    .join("");

  const first = coords[0];
  const last = coords[coords.length - 1];

  box.innerHTML = "<div style=\"display:flex;justify-content:space-between;font-size:0.78rem;margin-bottom:6px;\">"
    + "<span class=\"stat-label\">" + escapeHtml(titular) + " · " + serie.length + " día(s)</span>"
    + "<strong>" + fmt(last.val, moneda) + "</strong></div>"
    + "<svg viewBox=\"0 0 " + w + " " + h + "\" style=\"width:100%;height:auto;background:#0d1526;border-radius:10px;display:block;\">"
    + (coords.length > 1
        ? "<polyline fill=\"none\" stroke=\"#38bdf8\" stroke-width=\"2.5\" points=\"" + polyline + "\" />"
        : "")
    + dots
    + "</svg>"
    + "<div style=\"display:flex;justify-content:space-between;font-size:0.72rem;color:#94a3b8;margin-top:4px;\">"
    + "<span>" + escapeHtml(first.fecha) + " · " + fmt(first.val, moneda) + "</span>"
    + "<span>" + escapeHtml(last.fecha) + "</span></div>";
}

function buildPortfolioSummaryForAI() {
  const activas = state.inversiones.filter((x) => !x.en_historico);
  const titular = document.getElementById("resumenTitularFilter")?.value || "Todos";
  const rows = titular === "Todos"
    ? activas
    : activas.filter((x) => x.titular === titular);

  const capitalPorTitular = {};
  activas.forEach((x) => {
    capitalPorTitular[x.titular] = (capitalPorTitular[x.titular] || 0) + Number(x.invertido || 0);
  });

  const detalle = rows.map((x) => {
    const m = calcMetricas(x, capitalPorTitular);
    return {
      titular: x.titular,
      activo: x.activo,
      tipo: x.tipo_inversion,
      moneda: x.moneda,
      fecha_compra: x.fecha_compra,
      invertido: Number(m.compra.toFixed(2)),
      valor_actual: Number(m.actual.toFixed(2)),
      ganancia: Number(m.ganancia.toFixed(2)),
      tna_pct: Number(m.tna.toFixed(2)),
      peso_en_titular_pct: Number(m.porcCap.toFixed(2))
    };
  });

  return {
    filtro_titular: titular,
    dolar_referencia_ars: dolarRate,
    cantidad_posiciones: detalle.length,
    posiciones: detalle
  };
}

async function evaluarCarteraConGemini() {
  const outEl = document.getElementById("geminiResult");
  if (!session || !navigator.onLine) {
    if (outEl) outEl.innerHTML = "<p class=\"empty\">Iniciá sesión con conexión para evaluar la cartera.</p>";
    return;
  }

  const resumen = buildPortfolioSummaryForAI();
  if (!resumen.cantidad_posiciones) {
    if (outEl) outEl.innerHTML = "<p class=\"empty\">No hay posiciones activas para evaluar en este filtro.</p>";
    return;
  }

  if (outEl) outEl.innerHTML = "<p class=\"empty\">Analizando cartera con Gemini...</p>";

  try {
    const ok = await refreshSessionIfNeeded();
    if (!ok) {
      if (outEl) outEl.innerHTML = "<p class=\"empty\">Sesión vencida: volvé a ingresar.</p>";
      return;
    }

    const res = await fetch(SUPABASE_URL + "/functions/v1/swift-worker", {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ resumen })
    });
    const data = await res.json();
    if (!res.ok) {
      if (outEl) outEl.innerHTML = "<p class=\"empty\">Error: " + escapeHtml(data?.error || ("HTTP " + res.status)) + "</p>";
      return;
    }

    const text = String(data?.text || "").trim();
    if (!text) {
      if (outEl) outEl.innerHTML = "<p class=\"empty\">Gemini no devolvió texto para esta consulta.</p>";
      return;
    }

    if (outEl) {
      outEl.innerHTML = "<div style=\"font-size:0.86rem;line-height:1.45;white-space:pre-wrap;\">"
        + escapeHtml(text)
        + "</div>";
    }
  } catch (err) {
    if (outEl) outEl.innerHTML = "<p class=\"empty\">No se pudo conectar con la función: " + escapeHtml(err.message) + "</p>";
  }
}

function isFijoRow(row) {
  return String(row?.categoria || "").startsWith(FIJO_PREFIX);
}

function isCapInvRow(row) {
  return String(row?.categoria || "").startsWith(CAP_INV_PREFIX);
}

function isProyRow(row) {
  return String(row?.categoria || "").startsWith(PROY_PREFIX);
}

function parseFijoMeta(row) {
  const parts = String(row?.categoria || "").split("|");
  return {
    medio: parts[1] || "Efectivo",
    pagado: parts[2] === "1",
    periodo: parts[3] || String(row?.fecha || "").slice(0, 7)
  };
}

function parseGastoMeta(row) {
  const raw = String(row?.categoria || "");
  if (isFijoRow(row)) {
    const f = parseFijoMeta(row);
    return { medio: f.medio, tipo: "Fijo", periodo: f.periodo };
  }
  const parts = raw.split("|");
  if (parts.length >= 3) {
    return {
      medio: parts[0] || "Efectivo",
      tipo: parts[1] || "Otros",
      periodo: parts[2] || String(row?.fecha || "").slice(0, 7)
    };
  }
  const legacy = raw.split("·").map((s) => s.trim());
  return {
    medio: legacy[0] || "Efectivo",
    tipo: legacy[1] || "Otros",
    periodo: String(row?.fecha || "").slice(0, 7)
  };
}

function getGastoPeriodo(row) {
  return parseGastoMeta(row).periodo;
}

function buildFijoCategoria(medio, pagado, periodo) {
  return FIJO_PREFIX + medio + "|" + (pagado ? "1" : "0") + "|" + periodo;
}

function isEfectivoGasto(row) {
  if (isFijoRow(row)) {
    return parseFijoMeta(row).medio.toLowerCase() === "efectivo";
  }
  return parseGastoMeta(row).medio.toLowerCase() === "efectivo";
}

function ensureGastoPeriodoSelect() {
  const form = document.getElementById("gastoForm");
  if (!form) return null;
  let sel = document.getElementById("gastoPeriodo");
  const mesActual = currentMonthPrefix();
  const mesSiguiente = getNextPeriod(mesActual);
  if (!sel) {
    sel = document.createElement("select");
    sel.id = "gastoPeriodo";
    const fechaInput = document.getElementById("gastoFecha");
    const anchor = fechaInput?.parentElement || form.firstElementChild;
    form.insertBefore(sel, anchor);
  }
  const prev = sel.value;
  sel.innerHTML = "<option value=\"" + mesActual + "\">Imputar a mes actual (" + mesActual + ")</option>"
    + "<option value=\"" + mesSiguiente + "\">Imputar a mes siguiente (" + mesSiguiente + ")</option>";
  sel.value = prev === mesSiguiente ? mesSiguiente : mesActual;
  return sel;
}

function ensureFijoModal() {
  let overlay = document.getElementById("fijoModalOverlay");
  if (overlay) return overlay;

  overlay = document.createElement("div");
  overlay.id = "fijoModalOverlay";
  overlay.style.cssText = "position:fixed;inset:0;background:rgba(2,6,23,0.78);"
    + "display:none;align-items:center;justify-content:center;padding:16px;z-index:1000;";
  overlay.innerHTML = "<div class=\"card\" style=\"width:100%;max-width:420px;margin:0;\">"
    + "<div style=\"display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;\">"
    + "<h2 style=\"margin:0;\" id=\"fijoModalTitle\">Actualizar cosa a pagar</h2>"
    + "<button type=\"button\" class=\"btn-small\" id=\"fijoModalClose\">Cerrar</button>"
    + "</div>"
    + "<form id=\"fijoModalForm\">"
    + "<input id=\"fijoModalConcepto\" placeholder=\"Concepto (ej. Luz, Alquiler, Internet)\" required />"
    + "<div class=\"grid-2\">"
    + "<input id=\"fijoModalPeriodo\" type=\"month\" required />"
    + "<input id=\"fijoModalValor\" type=\"number\" step=\"0.01\" min=\"0.01\" placeholder=\"Valor\" required />"
    + "</div>"
    + "<div class=\"grid-2\">"
    + "<input id=\"fijoModalVencimiento\" type=\"date\" required />"
    + "<select id=\"fijoModalMedio\">"
    + "<option value=\"Efectivo\">Efectivo</option>"
    + "<option value=\"Tarjeta\">Tarjeta</option>"
    + "</select>"
    + "</div>"
    + "<button type=\"submit\">Guardar período</button>"
    + "</form>"
    + "</div>";

  document.body.appendChild(overlay);

  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) closeFijoModal();
  });
  document.getElementById("fijoModalClose").addEventListener("click", closeFijoModal);
  document.getElementById("fijoModalForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const concepto = document.getElementById("fijoModalConcepto").value.trim();
    const periodo = document.getElementById("fijoModalPeriodo").value || currentMonthPrefix();
    const valor = Number(document.getElementById("fijoModalValor").value);
    const vencimiento = document.getElementById("fijoModalVencimiento").value || getTodayLocal();
    const medio = document.getElementById("fijoModalMedio").value;

    const existing = state.gastos.find(
      (x) => isFijoRow(x)
        && x.descripcion.trim().toLowerCase() === concepto.toLowerCase()
        && parseFijoMeta(x).periodo === periodo
    );
    const keepPagado = existing ? parseFijoMeta(existing).pagado : false;
    closeFijoModal();
    await saveOrUpdateFijoMes(concepto, periodo, valor, vencimiento, medio, keepPagado);
  });

  return overlay;
}

function openFijoModal(defaults = {}) {
  const overlay = ensureFijoModal();
  const periodo = defaults.periodo || currentMonthPrefix();
  const conceptoEl = document.getElementById("fijoModalConcepto");
  const titleEl = document.getElementById("fijoModalTitle");

  conceptoEl.value = defaults.concepto || "";
  conceptoEl.readOnly = Boolean(defaults.lockConcepto);
  titleEl.textContent = defaults.lockConcepto
    ? "Actualizar " + defaults.concepto
    : "Nueva cosa a pagar";
  document.getElementById("fijoModalPeriodo").value = periodo;
  document.getElementById("fijoModalValor").value = defaults.valor != null ? String(defaults.valor) : "";
  document.getElementById("fijoModalVencimiento").value = defaults.vencimiento || getTodayLocal();
  document.getElementById("fijoModalMedio").value = defaults.medio || "Efectivo";

  overlay.style.display = "flex";
}

function closeFijoModal() {
  const overlay = document.getElementById("fijoModalOverlay");
  if (overlay) overlay.style.display = "none";
}

async function saveOrUpdateFijoMes(concepto, periodo, valor, vencimiento, medio, pagado) {
  const cleanPeriodo = String(periodo || currentMonthPrefix()).slice(0, 7);
  const existing = state.gastos.find(
    (x) => isFijoRow(x)
      && x.descripcion.trim().toLowerCase() === concepto.trim().toLowerCase()
      && parseFijoMeta(x).periodo === cleanPeriodo
  );

  const payload = {
    id: existing ? existing.id : newUuid(),
    hogar_id: session?.hogar_id || null,
    descripcion: existing ? existing.descripcion : concepto.trim(),
    categoria: buildFijoCategoria(medio, pagado, cleanPeriodo),
    monto: Number(valor),
    fecha: vencimiento
  };

  await idbPut("gastos", payload);
  await enqueueOp({ action: "upsert", table: "gastos", payload });
  await reloadLocalAndRender();
  if (session && navigator.onLine) {
    await syncNow();
  } else {
    updateAuthUI("Vencimiento guardado en cola offline");
  }
}

async function toggleFijoPagado(conceptoKey) {
  const mesActual = currentMonthPrefix();
  const rowsConcepto = state.gastos
    .filter((x) => isFijoRow(x) && x.descripcion.trim().toLowerCase() === conceptoKey)
    .sort((a, b) => parseFijoMeta(b).periodo.localeCompare(parseFijoMeta(a).periodo));
  if (!rowsConcepto.length) return;

  const actualRow = rowsConcepto.find((x) => parseFijoMeta(x).periodo === mesActual);
  if (actualRow) {
    const meta = parseFijoMeta(actualRow);
    await saveOrUpdateFijoMes(
      actualRow.descripcion,
      mesActual,
      actualRow.monto,
      actualRow.fecha,
      meta.medio,
      !meta.pagado
    );
    return;
  }

  const lastRow = rowsConcepto[0];
  const lastMeta = parseFijoMeta(lastRow);
  const day = String(lastRow.fecha || "").slice(8, 10) || "10";
  await saveOrUpdateFijoMes(lastRow.descripcion, mesActual, lastRow.monto, mesActual + "-" + day, lastMeta.medio, true);
}

function renderFijos() {
  const box = document.getElementById("fijosList");
  const histBox = document.getElementById("fijosHistList");
  if (!box) return;

  const mesActual = currentMonthPrefix();
  const mesSiguiente = getNextPeriod(mesActual);
  const mesAnterior = getPreviousPeriod(mesActual);
  const fixedRows = state.gastos.filter((x) => isFijoRow(x));

  const groups = new Map();
  fixedRows.forEach((row) => {
    const key = row.descripcion.trim().toLowerCase();
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  });

  if (!groups.size) {
    box.innerHTML = "<p class=\"empty\">Todavía no cargaste cosas a pagar.</p>";
  } else {
    const html = [];
    for (const [key, rows] of groups.entries()) {
      rows.sort((a, b) => parseFijoMeta(b).periodo.localeCompare(parseFijoMeta(a).periodo));
      const currentRow = rows.find((r) => parseFijoMeta(r).periodo === mesActual);
      const nextRow = rows.find((r) => parseFijoMeta(r).periodo === mesSiguiente);
      const prevRow = rows.find((r) => parseFijoMeta(r).periodo === mesAnterior);
      const refRow = currentRow || nextRow || rows[0];
      const refMeta = parseFijoMeta(refRow);
      const pagado = currentRow ? refMeta.pagado : false;
      const dueLabel = currentRow
        ? currentRow.fecha
        : (mesActual + "-" + (String(refRow.fecha || "").slice(8, 10) || "10"));
      const dotColor = pagado ? "#34d399" : "#f87171";

      let varLabel = "Sin base mes pasado";
      if (currentRow && prevRow && Number(prevRow.monto) > 0) {
        const pct = ((Number(currentRow.monto) - Number(prevRow.monto)) / Number(prevRow.monto)) * 100;
        varLabel = "Var. vs mes pasado: " + (pct >= 0 ? "+" : "") + pct.toFixed(1) + "%";
      } else if (!currentRow) {
        varLabel = "Sin cargar en " + mesActual;
      }

      const nextNote = nextRow
        ? " · Próx. (" + mesSiguiente + "): " + fmt(nextRow.monto)
        : "";

      html.push(
        "<div class=\"item\" style=\"align-items:flex-start;\">"
        + "<div style=\"display:flex;gap:10px;align-items:flex-start;\">"
        + "<button type=\"button\" class=\"fijo-check-btn\" data-key=\"" + escapeHtml(key) + "\" "
        + "aria-label=\"Cambiar estado de pago\" "
        + "style=\"width:24px;height:24px;min-width:24px;border-radius:6px;border:2px solid " + dotColor + ";"
        + "background:" + (pagado ? dotColor : "rgba(248,113,113,0.18)") + ";color:#082f49;font-weight:700;"
        + "cursor:pointer;padding:0;margin-top:2px;\">" + (pagado ? "✓" : "") + "</button>"
        + "<div>"
        + "<strong>" + escapeHtml(refRow.descripcion) + "</strong>"
        + "<div class=\"item-meta\">Vence: " + escapeHtml(dueLabel) + " · " + escapeHtml(refMeta.medio)
        + " · " + (pagado ? "Pagado" : "Pendiente") + escapeHtml(nextNote) + "</div>"
        + "<div class=\"item-meta\">" + escapeHtml(varLabel) + "</div>"
        + "</div></div>"
        + "<div class=\"item-right\">"
        + "<div><strong>" + (currentRow ? fmt(currentRow.monto) : "$0,00") + "</strong></div>"
        + "<button type=\"button\" class=\"del-btn fijo-edit-btn\" data-key=\"" + escapeHtml(key) + "\">Actualizar</button>"
        + "</div></div>"
      );
    }

    box.innerHTML = html.join("");

    box.querySelectorAll(".fijo-check-btn").forEach((btn) => {
      btn.addEventListener("click", () => toggleFijoPagado(btn.dataset.key));
    });

    box.querySelectorAll(".fijo-edit-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const rows = groups.get(btn.dataset.key) || [];
        if (!rows.length) return;
        const latest = rows[0];
        const latestMeta = parseFijoMeta(latest);
        const day = String(latest.fecha || "").slice(8, 10) || "10";
        openFijoModal({
          concepto: latest.descripcion,
          lockConcepto: true,
          periodo: mesSiguiente,
          valor: latest.monto,
          vencimiento: mesSiguiente + "-" + day,
          medio: latestMeta.medio
        });
      });
    });
  }

  if (histBox) {
    const sortedHist = [...fixedRows].sort((a, b) => {
      const pCmp = parseFijoMeta(b).periodo.localeCompare(parseFijoMeta(a).periodo);
      return pCmp !== 0 ? pCmp : (b.fecha || "").localeCompare(a.fecha || "");
    });
    histBox.innerHTML = sortedHist.length
      ? sortedHist.map((x) => {
          const meta = parseFijoMeta(x);
          return "<div class=\"item\">"
            + "<div><strong>" + escapeHtml(x.descripcion) + "</strong>"
            + "<div class=\"item-meta\">Período: " + escapeHtml(meta.periodo)
            + " · Vence: " + escapeHtml(x.fecha || "")
            + " · " + escapeHtml(meta.medio)
            + " · " + (meta.pagado ? "Pagado" : "Pendiente") + "</div></div>"
            + "<div class=\"item-right\"><div><strong>" + fmt(x.monto) + "</strong></div>"
            + "<button type=\"button\" class=\"del-btn\" data-store=\"gastos\" data-id=\"" + escapeHtml(x.id) + "\">Eliminar</button></div>"
            + "</div>";
        }).join("")
      : "<p class=\"empty\">Sin registros históricos todavía.</p>";
  }
}

function renderMovimientos(storeName, listId, mesId, totalId) {
  const mesPrefix = currentMonthPrefix();
  const source = storeName === "gastos"
    ? state.gastos.filter((x) => !isFijoRow(x))
    : state.ingresos.filter((x) => !isCapInvRow(x) && !isProyRow(x));
  const sorted = [...source].sort((a, b) => (b.fecha || "").localeCompare(a.fecha || ""));

  const rowPeriod = (x) => (
    storeName === "gastos"
      ? getGastoPeriodo(x)
      : String(x.fecha || "").slice(0, 7)
  );

  const allForStore = storeName === "gastos"
    ? state.gastos
    : state.ingresos.filter((x) => !isCapInvRow(x) && !isProyRow(x));

  const mesRows = allForStore.filter((x) => rowPeriod(x) === mesPrefix);
  const mesSumAll = mesRows.reduce((acc, x) => acc + Number(x.monto), 0);

  const mesEl = document.getElementById(mesId);
  if (mesEl) mesEl.textContent = fmt(mesSumAll);

  if (storeName === "gastos") {
    ensureGastoPeriodoSelect();
    const efectivoEl = document.getElementById("gastoMesEfectivo");
    if (efectivoEl) {
      const mesEfectivo = mesRows
        .filter((x) => isEfectivoGasto(x))
        .reduce((acc, x) => acc + Number(x.monto), 0);
      efectivoEl.textContent = fmt(mesEfectivo);
    }
  } else if (totalId) {
    const totalEl = document.getElementById(totalId);
    if (totalEl) {
      const totalSumAll = allForStore.reduce((acc, x) => acc + Number(x.monto), 0);
      totalEl.textContent = fmt(totalSumAll);
    }
  }

  const listEl = document.getElementById(listId);
  if (listEl) {
    listEl.innerHTML = sorted.length
      ? sorted.map((x) => {
          const metaText = storeName === "gastos"
            ? (() => {
                const gm = parseGastoMeta(x);
                return gm.medio + " · " + gm.tipo + " · Período: " + gm.periodo + " · " + (x.fecha || "");
              })()
            : (String(x.categoria || "") + " · " + String(x.fecha || ""));
          return "<div class=\"item\">"
            + "<div><strong>" + escapeHtml(x.descripcion) + "</strong>"
            + "<div class=\"item-meta\">" + escapeHtml(metaText) + "</div></div>"
            + "<div class=\"item-right\"><div><strong>" + fmt(x.monto) + "</strong></div>"
            + "<button type=\"button\" class=\"del-btn\" data-store=\"" + storeName + "\" data-id=\"" + escapeHtml(x.id) + "\">Eliminar</button></div>"
            + "</div>";
        }).join("")
      : "<p class=\"empty\">Todavía no hay registros.</p>";
  }
  return mesSumAll;
}

function renderIngresosResumen() {
  const mesPrefix = currentMonthPrefix();
  const anioPrefix = mesPrefix.slice(0, 4);

  const ingresosReales = state.ingresos.filter((x) => !isCapInvRow(x) && !isProyRow(x));
  const ingresosTotales = ingresosReales
    .filter((x) => String(x.fecha || "").startsWith(mesPrefix))
    .reduce((acc, x) => acc + Number(x.monto || 0), 0);

  const gastosEfectivoMes = state.gastos
    .filter((x) => getGastoPeriodo(x) === mesPrefix && isEfectivoGasto(x))
    .reduce((acc, x) => acc + Number(x.monto || 0), 0);

  const capRows = state.ingresos
    .filter((x) => isCapInvRow(x))
    .sort((a, b) => (b.fecha || "").localeCompare(a.fecha || ""));

  const capMes = capRows
    .filter((x) => String(x.fecha || "").startsWith(mesPrefix))
    .reduce((acc, x) => acc + Number(x.monto || 0), 0);

  const capAnio = capRows
    .filter((x) => String(x.fecha || "").startsWith(anioPrefix))
    .reduce((acc, x) => acc + Number(x.monto || 0), 0);

  const capTotal = capRows.reduce((acc, x) => acc + Number(x.monto || 0), 0);
  const disponible = ingresosTotales - gastosEfectivoMes - capMes;

  const ingMesEl = document.getElementById("ingresoMes");
  if (ingMesEl) ingMesEl.textContent = fmt(ingresosTotales);

  const dispEl = document.getElementById("disponibleInversion");
  if (dispEl) {
    dispEl.textContent = (disponible >= 0 ? "" : "-") + fmt(Math.abs(disponible));
    dispEl.className = "stat-value " + (disponible >= 0 ? "pos" : "neg");
  }

  const capMesEl = document.getElementById("capInvMes");
  const capAnioEl = document.getElementById("capInvAnio");
  const capTotalEl = document.getElementById("capInvTotal");
  if (capMesEl) capMesEl.textContent = fmt(capMes);
  if (capAnioEl) capAnioEl.textContent = fmt(capAnio);
  if (capTotalEl) capTotalEl.textContent = fmt(capTotal);

  const capListEl = document.getElementById("capInvList");
  if (capListEl) {
    capListEl.innerHTML = capRows.length
      ? capRows.map((x) => (
          "<div class=\"item\">"
          + "<div><strong>" + escapeHtml(x.descripcion) + "</strong>"
          + "<div class=\"item-meta\">Capital invertido · " + escapeHtml(x.fecha || "") + "</div></div>"
          + "<div class=\"item-right\"><div><strong>" + fmt(x.monto) + "</strong></div>"
          + "<button type=\"button\" class=\"del-btn\" data-store=\"ingresos\" data-id=\"" + escapeHtml(x.id) + "\">Eliminar</button></div>"
          + "</div>"
        )).join("")
      : "<p class=\"empty\">Sin aportes de capital cargados.</p>";
  }
}

function defaultProyConfig() {
  return {
    inicio: "2027-01",
    capitalInicial: 3591577,
    tasaMensualPct: 1.67,
    inflacionMensualPct: 1.5,
    tramos: [
      { id: newUuid(), desde: "2027-01", hasta: "2027-08", monto: 1800000 },
      { id: newUuid(), desde: "2027-09", hasta: "2036-12", monto: 1300000 }
    ],
    eventos: [
      { id: newUuid(), tipo: "extra", mes: "2027-06", desc: "Ahorro extra", monto: 2000000 },
      { id: newUuid(), tipo: "extra", mes: "2027-11", desc: "Ahorro extra", monto: 2600000 },
      { id: newUuid(), tipo: "extra", mes: "2027-12", desc: "Ahorro extra", monto: 2000000 }
    ]
  };
}

function loadProyConfig() {
  const remoteRow = state.ingresos.find((x) => isProyRow(x));
  if (remoteRow) {
    try {
      const parsed = JSON.parse(remoteRow.descripcion);
      if (parsed && parsed.inicio) return { ...defaultProyConfig(), ...parsed };
    } catch {}
  }
  try {
    const raw = localStorage.getItem(PROY_LOCAL_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.inicio) return { ...defaultProyConfig(), ...parsed };
    }
  } catch {}
  return defaultProyConfig();
}

async function saveProyConfig(cfg) {
  localStorage.setItem(PROY_LOCAL_KEY, JSON.stringify(cfg));
  const existing = state.ingresos.find((x) => isProyRow(x));
  const payload = normalizeRecord("ingresos", {
    id: existing ? existing.id : newUuid(),
    hogar_id: session?.hogar_id || null,
    descripcion: JSON.stringify(cfg),
    categoria: PROY_PREFIX + "CONFIG",
    monto: 0.01,
    fecha: getTodayLocal()
  });
  await idbPut("ingresos", payload);
  await enqueueOp({ action: "upsert", table: "ingresos", payload });
  await reloadLocalAndRender();
  if (session && navigator.onLine) {
    await syncNow();
  } else {
    updateAuthUI("Proyección guardada en cola offline");
  }
}
function buildProyeccionRows(cfg) {
  const tasa = Number(cfg.tasaMensualPct || 0) / 100;
  const infl = Number(cfg.inflacionMensualPct || 0) / 100;
  const dolarRef = dolarRate > 0 ? dolarRate : 1;

  const ahorroRealPorMes = {};
  state.ingresos
    .filter((x) => isCapInvRow(x))
    .forEach((x) => {
      const ym = String(x.fecha || "").slice(0, 7);
      ahorroRealPorMes[ym] = (ahorroRealPorMes[ym] || 0) + Number(x.monto || 0);
    });

  const snapPorMes = {};
  dailySnapshots
    .filter((s) => s.titular === "Todos")
    .sort((a, b) => a.fecha.localeCompare(b.fecha))
    .forEach((s) => {
      snapPorMes[String(s.fecha).slice(0, 7)] = s;
    });

  const rows = [];
  let saldoEst = Number(cfg.capitalInicial || 0);
  let prevCapReal = null;

  for (let i = 0; i < 120; i++) {
    const mes = addMonthsYm(cfg.inicio, i);
    const tramo = (cfg.tramos || []).find((t) => mes >= t.desde && mes <= t.hasta);
    const ahorroBase = i === 0 ? 0 : Number(tramo?.monto || 0);

    const evsMes = (cfg.eventos || []).filter((ev) => ev.mes === mes);
    const ahorroExtra = evsMes
      .filter((ev) => ev.tipo === "extra")
      .reduce((acc, ev) => acc + Number(ev.monto || 0), 0);
    const hitosArs = evsMes
      .filter((ev) => ev.tipo === "hito")
      .reduce((acc, ev) => acc + Number(ev.monto || 0), 0);

    const flujoNeto = ahorroBase + ahorroExtra - hitosArs;
    const baseConFlujo = i === 0 ? saldoEst : saldoEst + flujoNeto;
    const intEst = baseConFlujo * tasa;
    const capMasIntEst = baseConFlujo + intEst;
    const factorInfl = Math.pow(1 + infl, i);
    const capRealMonedaHoy = capMasIntEst / factorInfl;

    const snap = snapPorMes[mes] || null;
    const ahorroReal = Number(ahorroRealPorMes[mes] || 0);
    const capReal = snap ? Number(snap.valor_ars) : null;
    const mepMes = snap && Number(snap.dolar_venta) > 0 ? Number(snap.dolar_venta) : dolarRef;
    const intReal = capReal != null && prevCapReal != null
      ? capReal - prevCapReal - ahorroReal
      : null;
    const tasaRealPct = intReal != null && prevCapReal > 0
      ? (intReal / prevCapReal) * 100
      : null;
    if (capReal != null) prevCapReal = capReal;

    rows.push({
      mes,
      ahorroBase,
      ahorroExtra,
      hitosArs,
      baseConFlujo,
      intEst,
      capMasIntEst,
      capRealMonedaHoy,
      capUsd: capMasIntEst / mepMes,
      ahorroReal,
      capReal,
      intReal,
      tasaRealPct,
      mepMes,
      desvioCap: capReal != null ? capReal - capMasIntEst : null
    });

    saldoEst = capMasIntEst;
  }
  return rows;
}

function fmtCompactAxis(val, moneda) {
  const prefix = moneda === "USD" ? "US$" : "$";
  const abs = Math.abs(val);
  const sign = val < 0 ? "-" : "";
  if (abs >= 1e9) return sign + prefix + (abs / 1e9).toFixed(1) + "B";
  if (abs >= 1e6) return sign + prefix + (abs / 1e6).toFixed(1) + "M";
  if (abs >= 1e3) return sign + prefix + Math.round(abs / 1e3) + "k";
  return sign + prefix + Math.round(abs);
}

function renderProyeccionChart(rows, moneda) {
  const box = document.getElementById("proyChart");
  if (!box || !rows.length) return;

  const estVals = rows.map((r) => (moneda === "USD" ? r.capUsd : r.capMasIntEst));
  const realPoints = rows
    .map((r, i) => ({
      i,
      val: r.capReal != null ? (moneda === "USD" ? r.capReal / r.mepMes : r.capReal) : null
    }))
    .filter((p) => p.val != null);

  const allVals = [...estVals, ...realPoints.map((p) => p.val)];
  const minVal = Math.min(0, ...allVals);
  const maxVal = Math.max(...allVals);
  const span = maxVal - minVal || 1;

  const w = 360;
  const h = 200;
  const padL = 48;
  const padR = 12;
  const padT = 14;
  const padB = 28;
  const usableW = w - padL - padR;
  const usableH = h - padT - padB;
  const baseY = padT + usableH;

  const toX = (idx) => (
    rows.length === 1 ? padL + usableW / 2 : padL + (idx / (rows.length - 1)) * usableW
  );
  const toY = (v) => padT + usableH - ((v - minVal) / span) * usableH;

  const yTicks = [0, 0.33, 0.67, 1].map((t) => {
    const v = minVal + span * t;
    const y = toY(v);
    return "<line x1=\"" + padL + "\" y1=\"" + y.toFixed(1) + "\" x2=\"" + (w - padR) + "\" y2=\"" + y.toFixed(1) + "\" stroke=\"#1e293b\" stroke-width=\"1\" />"
      + "<text x=\"" + (padL - 5) + "\" y=\"" + (y + 3).toFixed(1) + "\" text-anchor=\"end\" font-size=\"8.5\" fill=\"#94a3b8\">"
      + escapeHtml(fmtCompactAxis(v, moneda)) + "</text>";
  }).join("");

  const yearIndices = [];
  const seenYears = new Set();
  rows.forEach((r, i) => {
    const y = r.mes.slice(0, 4);
    const m = r.mes.slice(5, 7);
    if (!seenYears.has(y) && (i === 0 || m === "01")) {
      seenYears.add(y);
      yearIndices.push({ i, year: "'" + y.slice(2) });
    }
  });
  const xTicks = yearIndices.map((item) => {
    const x = toX(item.i);
    return "<line x1=\"" + x.toFixed(1) + "\" y1=\"" + padT + "\" x2=\"" + x.toFixed(1) + "\" y2=\"" + baseY + "\" stroke=\"#1e293b\" stroke-dasharray=\"2,3\" stroke-width=\"1\" />"
      + "<text x=\"" + x.toFixed(1) + "\" y=\"" + (h - 9) + "\" text-anchor=\"middle\" font-size=\"8\" fill=\"#94a3b8\">"
      + escapeHtml(item.year) + "</text>";
  }).join("");

  const estPoly = estVals.map((v, i) => toX(i).toFixed(1) + "," + toY(v).toFixed(1)).join(" ");
  const estArea = toX(0).toFixed(1) + "," + baseY + " " + estPoly + " " + toX(rows.length - 1).toFixed(1) + "," + baseY;
  const realPoly = realPoints.map((p) => toX(p.i).toFixed(1) + "," + toY(p.val).toFixed(1)).join(" ");

  const hitoDots = rows
    .map((r, i) => {
      if (r.hitosArs <= 0) return "";
      const x = toX(i);
      const y = toY(estVals[i]);
      return "<circle cx=\"" + x.toFixed(1) + "\" cy=\"" + y.toFixed(1) + "\" r=\"3.4\" fill=\"#fb923c\" stroke=\"#0d1526\" stroke-width=\"1\" />";
    })
    .join("");

  const realDots = realPoints
    .map((p) => "<circle cx=\"" + toX(p.i).toFixed(1) + "\" cy=\"" + toY(p.val).toFixed(1) + "\" r=\"2.6\" fill=\"#34d399\" />")
    .join("");

  box.innerHTML = "<div id=\"proyTooltip\" style=\"font-size:0.75rem;background:#0d1526;border:1px solid #253352;border-radius:8px;padding:6px 10px;margin-bottom:6px;min-height:30px;color:#cbd5e1;\">"
    + "Tocá o deslizá sobre el gráfico para ver cada mes</div>"
    + "<svg id=\"proyChartSvg\" viewBox=\"0 0 " + w + " " + h + "\" style=\"width:100%;height:auto;background:#0d1526;border-radius:10px;display:block;touch-action:none;\">"
    + yTicks
    + xTicks
    + "<polygon fill=\"rgba(56,189,248,0.14)\" points=\"" + estArea + "\" />"
    + "<polyline fill=\"none\" stroke=\"#38bdf8\" stroke-width=\"2.2\" points=\"" + estPoly + "\" />"
    + (realPoints.length > 1
        ? "<polyline fill=\"none\" stroke=\"#34d399\" stroke-width=\"2.2\" points=\"" + realPoly + "\" />"
        : "")
    + realDots
    + hitoDots
    + "<line id=\"proyCursorLine\" x1=\"0\" y1=\"" + padT + "\" x2=\"0\" y2=\"" + baseY + "\" stroke=\"#94a3b8\" stroke-width=\"1\" stroke-dasharray=\"3,2\" style=\"display:none;\" />"
    + "<circle id=\"proyCursorDot\" cx=\"0\" cy=\"0\" r=\"4\" fill=\"#38bdf8\" stroke=\"#f8fafc\" stroke-width=\"1.2\" style=\"display:none;\" />"
    + "</svg>"
    + "<div style=\"display:flex;justify-content:space-between;flex-wrap:wrap;gap:6px;font-size:0.72rem;color:#94a3b8;margin-top:6px;\">"
    + "<span>● <span style=\"color:#38bdf8;\">Estimado</span> (" + escapeHtml(rows[0].mes) + " → " + escapeHtml(rows[rows.length - 1].mes) + ")</span>"
    + "<span>● <span style=\"color:#34d399;\">Real</span> · ● <span style=\"color:#fb923c;\">Hito</span></span></div>";

  const svg = document.getElementById("proyChartSvg");
  const tip = document.getElementById("proyTooltip");
  const cLine = document.getElementById("proyCursorLine");
  const cDot = document.getElementById("proyCursorDot");
  if (!svg || !tip || !cLine || !cDot) return;

  const updateAtClientX = (clientX) => {
    const rect = svg.getBoundingClientRect();
    if (!rect.width) return;
    const relX = ((clientX - rect.left) / rect.width) * w;
    const ratio = Math.max(0, Math.min(1, (relX - padL) / usableW));
    const idx = Math.round(ratio * (rows.length - 1));
    const r = rows[idx];
    const estVal = estVals[idx];
    const cx = toX(idx);
    const cy = toY(estVal);

    cLine.setAttribute("x1", cx.toFixed(1));
    cLine.setAttribute("x2", cx.toFixed(1));
    cLine.style.display = "block";
    cDot.setAttribute("cx", cx.toFixed(1));
    cDot.setAttribute("cy", cy.toFixed(1));
    cDot.style.display = "block";

    const realText = r.capReal != null
      ? " · Real: <strong>" + fmt(moneda === "USD" ? r.capReal / r.mepMes : r.capReal, moneda) + "</strong>"
      : "";
    const hitoText = r.hitosArs > 0
      ? " · <span style=\"color:#fb923c;\">Hito: -" + fmt(r.hitosArs, "ARS") + "</span>"
      : "";
    const extraText = r.ahorroExtra > 0
      ? " · <span style=\"color:#34d399;\">Extra: +" + fmt(r.ahorroExtra, "ARS") + "</span>"
      : "";

    tip.innerHTML = "<strong>" + escapeHtml(r.mes) + "</strong> · Est.: <strong>"
      + fmt(estVal, moneda) + "</strong>" + realText + hitoText + extraText;
  };

  svg.addEventListener("pointerdown", (e) => updateAtClientX(e.clientX));
  svg.addEventListener("pointermove", (e) => {
    if (e.pointerType === "mouse" || e.buttons > 0) updateAtClientX(e.clientX);
  });
}


function renderProyeccion() {
  const tablaEl = document.getElementById("proyTabla");
  if (!tablaEl) return;

  const cfg = loadProyConfig();
  const moneda = document.getElementById("proyMoneda")?.value || "ARS";
  const rows = buildProyeccionRows(cfg);

  const inicioEl = document.getElementById("proyInicio");
  const capEl = document.getElementById("proyCapInicial");
  const tasaEl = document.getElementById("proyTasaMensual");
  const inflEl = document.getElementById("proyInflacionMensual");
  if (inicioEl && document.activeElement !== inicioEl) inicioEl.value = cfg.inicio;
  if (capEl && document.activeElement !== capEl) capEl.value = String(cfg.capitalInicial);
  if (tasaEl && document.activeElement !== tasaEl) tasaEl.value = String(cfg.tasaMensualPct);
  if (inflEl && document.activeElement !== inflEl) inflEl.value = String(cfg.inflacionMensualPct);

  const last = rows[rows.length - 1];
  const mesHoy = currentMonthPrefix();
  const rowHoy = rows.find((r) => r.mes === mesHoy) || rows[0];
  const totalHitos = rows.reduce((acc, r) => acc + r.hitosArs, 0);

  document.getElementById("proyFinalEst").textContent = moneda === "USD"
    ? fmt(last.capUsd, "USD")
    : fmt(last.capMasIntEst, "ARS");
  document.getElementById("proyFinalReal").textContent = fmt(
    moneda === "USD" ? last.capRealMonedaHoy / last.mepMes : last.capRealMonedaHoy,
    moneda
  );
  const desvioEl = document.getElementById("proyDesvioActual");
  if (rowHoy.desvioCap != null) {
    const dv = moneda === "USD" ? rowHoy.desvioCap / rowHoy.mepMes : rowHoy.desvioCap;
    desvioEl.textContent = (dv >= 0 ? "+" : "") + fmt(dv, moneda);
    desvioEl.className = "stat-value " + (dv >= 0 ? "pos" : "neg");
  } else {
    desvioEl.textContent = "Sin foto";
    desvioEl.className = "stat-value";
  }
  document.getElementById("proyTotalHitos").textContent = fmt(totalHitos, "ARS");

  renderProyeccionChart(rows, moneda);

  const tramosEl = document.getElementById("proyTramosList");
  tramosEl.innerHTML = (cfg.tramos || []).length
    ? cfg.tramos.map((t) => (
        "<div class=\"item\">"
        + "<div><strong>" + escapeHtml(t.desde) + " → " + escapeHtml(t.hasta) + "</strong></div>"
        + "<div class=\"item-right\"><div><strong>" + fmt(t.monto, "ARS") + "/mes</strong></div>"
        + "<button type=\"button\" class=\"del-btn proy-del-tramo\" data-id=\"" + escapeHtml(t.id) + "\">Eliminar</button></div>"
        + "</div>"
      )).join("")
    : "<p class=\"empty\">Sin tramos cargados.</p>";

  tramosEl.querySelectorAll(".proy-del-tramo").forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = { ...cfg, tramos: cfg.tramos.filter((t) => t.id !== btn.dataset.id) };
      saveProyConfig(next);
    });
  });

  const eventosEl = document.getElementById("proyEventosList");
  eventosEl.innerHTML = (cfg.eventos || []).length
    ? [...cfg.eventos]
        .sort((a, b) => a.mes.localeCompare(b.mes))
        .map((ev) => (
          "<div class=\"item\">"
          + "<div><strong>" + escapeHtml(ev.desc) + "</strong>"
          + "<div class=\"item-meta\">" + escapeHtml(ev.mes) + " · "
          + (ev.tipo === "hito" ? "Hito (-)" : "Extra (+)") + "</div></div>"
          + "<div class=\"item-right\"><div class=\"" + (ev.tipo === "hito" ? "neg" : "pos") + "\"><strong>"
          + (ev.tipo === "hito" ? "-" : "+") + fmt(ev.monto, "ARS") + "</strong></div>"
          + "<button type=\"button\" class=\"del-btn proy-del-ev\" data-id=\"" + escapeHtml(ev.id) + "\">Eliminar</button></div>"
          + "</div>"
        )).join("")
    : "<p class=\"empty\">Sin hitos ni aportes extra cargados.</p>";

  eventosEl.querySelectorAll(".proy-del-ev").forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = { ...cfg, eventos: cfg.eventos.filter((ev) => ev.id !== btn.dataset.id) };
      saveProyConfig(next);
    });
  });

  const detBtn = document.getElementById("proyDetalleBtn");
  if (detBtn) {
    detBtn.textContent = proyShowDetalle ? "Vista compacta" : "Ver detalle";
  }

  const headExtra = proyShowDetalle
    ? "<th style=\"text-align:right;padding:6px;\">Int. est.</th>"
      + "<th style=\"text-align:right;padding:6px;\">Pesos hoy</th>"
      + "<th style=\"text-align:right;padding:6px;\">MEP</th>"
      + "<th style=\"text-align:right;padding:6px;\">Tasa real</th>"
    : "";

  const bodyHtml = rows.map((r) => {
    const netoFlujo = r.ahorroBase + r.ahorroExtra - r.hitosArs;
    const estVal = moneda === "USD" ? r.capUsd : r.capMasIntEst;
    const realVal = r.capReal != null ? (moneda === "USD" ? r.capReal / r.mepMes : r.capReal) : null;
    const desv = r.desvioCap != null ? (moneda === "USD" ? r.desvioCap / r.mepMes : r.desvioCap) : null;
    const extraCols = proyShowDetalle
      ? "<td style=\"text-align:right;padding:6px;\">" + fmt(r.intEst, "ARS") + "</td>"
        + "<td style=\"text-align:right;padding:6px;\">" + fmt(r.capRealMonedaHoy, "ARS") + "</td>"
        + "<td style=\"text-align:right;padding:6px;\">" + fmt(r.mepMes, "ARS") + "</td>"
        + "<td style=\"text-align:right;padding:6px;\">" + (r.tasaRealPct != null ? r.tasaRealPct.toFixed(2) + "%" : "—") + "</td>"
      : "";

    return "<tr>"
      + "<td style=\"padding:6px;\">" + escapeHtml(r.mes) + "</td>"
      + "<td style=\"text-align:right;padding:6px;\" class=\"" + (netoFlujo < 0 ? "neg" : "") + "\">"
      + (netoFlujo >= 0 ? "+" : "") + fmt(netoFlujo, "ARS") + "</td>"
      + "<td style=\"text-align:right;padding:6px;\">" + fmt(estVal, moneda) + "</td>"
      + "<td style=\"text-align:right;padding:6px;\">" + (realVal != null ? fmt(realVal, moneda) : "—") + "</td>"
      + "<td style=\"text-align:right;padding:6px;\" class=\"" + (desv == null ? "" : (desv >= 0 ? "pos" : "neg")) + "\">"
      + (desv != null ? (desv >= 0 ? "+" : "") + fmt(desv, moneda) : "—") + "</td>"
      + extraCols
      + "</tr>";
  }).join("");

  tablaEl.innerHTML = "<table style=\"width:100%;border-collapse:collapse;font-size:0.75rem;white-space:nowrap;\">"
    + "<thead><tr>"
    + "<th style=\"text-align:left;padding:6px;\">Mes</th>"
    + "<th style=\"text-align:right;padding:6px;\">Ahorro/Hito</th>"
    + "<th style=\"text-align:right;padding:6px;\">Estimado</th>"
    + "<th style=\"text-align:right;padding:6px;\">Real</th>"
    + "<th style=\"text-align:right;padding:6px;\">Desvío</th>"
    + headExtra
    + "</tr></thead><tbody>" + bodyHtml + "</tbody></table>";
}

function renderAll() {
  renderInversiones();
  renderFijos();
  renderMovimientos("gastos", "gastoList", "gastoMes", "gastoTotal");
  renderMovimientos("ingresos", "ingresoList", "ingresoMes", null);
  renderIngresosResumen();
  renderProyeccion();

  document.querySelectorAll(".del-btn[data-store]").forEach((btn) => {
    btn.addEventListener("click", () => removeRecord(btn.dataset.store, btn.dataset.id));
  });

  document.querySelectorAll(".hist-btn").forEach((btn) => {
    btn.addEventListener("click", () => cerrarOperacion(btn.dataset.id));
  });
}

function bindEvents() {
  ensureGastoPeriodoSelect();

  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.onclick = () => {
      const tab = btn.dataset.tab;
      document.querySelectorAll(".tab-btn").forEach((b) => {
        b.classList.toggle("active", b === btn);
      });
      document.querySelectorAll(".view").forEach((v) => {
        v.classList.toggle("active", v.id === "view-" + tab);
      });
      const titleEl = document.getElementById("pageTitle");
      if (titleEl && titles[tab]) {
        titleEl.textContent = titles[tab];
      }
    };
  });

  document.getElementById("nuevoFijoBtn")?.addEventListener("click", () => {
    openFijoModal({
      concepto: "",
      lockConcepto: false,
      periodo: currentMonthPrefix(),
      vencimiento: getTodayLocal(),
      medio: "Efectivo"
    });
  });

  document.getElementById("invForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const tasaRaw = document.getElementById("invTasaCerrada")?.value || "";
    await createRecord("inversiones", {
      activo: document.getElementById("invActivo")?.value.trim() || "",
      titular: document.getElementById("invTitular")?.value.trim() || "",
      moneda: document.getElementById("invMoneda")?.value || "ARS",
      invertido: Number(document.getElementById("invInvertido")?.value || 0),
      valor_actual: Number(document.getElementById("invCantidad")?.value || 0),
      fecha_compra: document.getElementById("invFecha")?.value || getTodayLocal(),
      tipo_inversion: document.getElementById("invTipo")?.value || "Acciones Cedear",
      tasa_cerrada: tasaRaw !== "" ? Number(tasaRaw) : null
    });
    e.target.reset();
    const invFechaEl = document.getElementById("invFecha");
    if (invFechaEl) invFechaEl.value = getTodayLocal();
  });

  document.getElementById("gastoForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const medio = document.getElementById("gastoMedioPago")?.value || "Efectivo";
    const tipo = document.getElementById("gastoTipo")?.value || "Otros";
    const fecha = document.getElementById("gastoFecha")?.value || getTodayLocal();
    const periodo = document.getElementById("gastoPeriodo")?.value || String(fecha).slice(0, 7);
    await createRecord("gastos", {
      descripcion: document.getElementById("gastoDesc")?.value.trim() || "",
      categoria: medio + "|" + tipo + "|" + periodo,
      monto: Number(document.getElementById("gastoMonto")?.value || 0),
      fecha
    });
    e.target.reset();
    ensureGastoPeriodoSelect();
    const gastoFechaEl = document.getElementById("gastoFecha");
    if (gastoFechaEl) gastoFechaEl.value = getTodayLocal();
  });

  document.getElementById("capInvForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    await createRecord("ingresos", {
      descripcion: document.getElementById("capInvDesc")?.value.trim() || "",
      categoria: CAP_INV_PREFIX + "Capital invertido",
      monto: Number(document.getElementById("capInvMonto")?.value || 0),
      fecha: document.getElementById("capInvFecha")?.value || getTodayLocal()
    });
    e.target.reset();
    const capInvFechaEl = document.getElementById("capInvFecha");
    if (capInvFechaEl) capInvFechaEl.value = getTodayLocal();
  });

  document.getElementById("ingresoForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    await createRecord("ingresos", {
      descripcion: document.getElementById("ingresoDesc")?.value.trim() || "",
      categoria: document.getElementById("ingresoCat")?.value.trim() || "",
      monto: Number(document.getElementById("ingresoMonto")?.value || 0),
      fecha: document.getElementById("ingresoFecha")?.value || getTodayLocal()
    });
    e.target.reset();
    const ingresoFechaEl = document.getElementById("ingresoFecha");
    if (ingresoFechaEl) ingresoFechaEl.value = getTodayLocal();
  });

  document.getElementById("proyMoneda")?.addEventListener("change", renderProyeccion);
  document.getElementById("proyDetalleBtn")?.addEventListener("click", () => {
    proyShowDetalle = !proyShowDetalle;
    renderProyeccion();
  });

  document.getElementById("proyBaseForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const cfg = loadProyConfig();
    await saveProyConfig({
      ...cfg,
      inicio: document.getElementById("proyInicio")?.value || cfg.inicio,
      capitalInicial: Number(document.getElementById("proyCapInicial")?.value || 0),
      tasaMensualPct: Number(document.getElementById("proyTasaMensual")?.value || 0),
      inflacionMensualPct: Number(document.getElementById("proyInflacionMensual")?.value || 0)
    });
  });

  document.getElementById("proyTramoForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const cfg = loadProyConfig();
    const desde = document.getElementById("proyTramoDesde")?.value || cfg.inicio;
    const hasta = document.getElementById("proyTramoHasta")?.value || desde;
    const monto = Number(document.getElementById("proyTramoMonto")?.value || 0);
    await saveProyConfig({
      ...cfg,
      tramos: [...(cfg.tramos || []), { id: newUuid(), desde, hasta, monto }]
    });
    e.target.reset();
  });

  document.getElementById("proyEventoForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const cfg = loadProyConfig();
    const desc = document.getElementById("proyEventoDesc")?.value.trim() || "";
    const tipo = document.getElementById("proyEventoTipo")?.value || "hito";
    const mes = document.getElementById("proyEventoMes")?.value || cfg.inicio;
    const monto = Number(document.getElementById("proyEventoMonto")?.value || 0);
    await saveProyConfig({
      ...cfg,
      eventos: [...(cfg.eventos || []), { id: newUuid(), desc, tipo, mes, monto }]
    });
    e.target.reset();
  });

  document.getElementById("exportBtn")?.addEventListener("click", () => {
    const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "finanzas-backup-" + getTodayLocal() + ".json";
    a.click();
    URL.revokeObjectURL(url);
  });

  document.getElementById("importBtn")?.addEventListener("click", () => {
    document.getElementById("importFile")?.click();
  });

  document.getElementById("importFile")?.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const parsed = JSON.parse(await file.text());
    for (const name of STORES) {
      if (Array.isArray(parsed[name])) {
        for (const item of parsed[name]) {
          const normalized = normalizeRecord(name, {
            ...item,
            id: typeof item.id === "string" && item.id.includes("-") ? item.id : newUuid()
          });
          await idbPut(name, normalized);
          await enqueueOp({ action: "upsert", table: name, payload: normalized });
        }
      }
    }
    e.target.value = "";
    await reloadLocalAndRender();
    if (session && navigator.onLine) {
      await syncNow();
    } else {
      updateAuthUI("Respaldo en cola offline");
    }
  });
}

window.addEventListener("online", () => {
  if (session) syncNow("Conexión recuperada, sincronizando...");
});

(async function init() {
  const today = getTodayLocal();
  const invFechaEl = document.getElementById("invFecha");
  const gastoFechaEl = document.getElementById("gastoFecha");
  const ingresoFechaEl = document.getElementById("ingresoFecha");
  const capInvFechaEl = document.getElementById("capInvFecha");
  if (invFechaEl) invFechaEl.value = today;
  if (gastoFechaEl) gastoFechaEl.value = today;
  if (ingresoFechaEl) ingresoFechaEl.value = today;
  if (capInvFechaEl) capInvFechaEl.value = today;

  bindEvents();

  document.getElementById("dolarTipo")?.addEventListener("change", async () => {
    await fetchDolar();
    await captureDailySnapshot();
  });
  document.getElementById("chartMoneda")?.addEventListener("change", renderEvolucionChart);
  document.getElementById("resumenTitularFilter")?.addEventListener("change", renderEvolucionChart);
  document.getElementById("geminiEvalBtn")?.addEventListener("click", evaluarCarteraConGemini);

  session = loadSession();
  db = await openDB();
  dailySnapshots = loadSnapshotsLocal();
  await reloadLocalAndRender();
  renderEvolucionChart();
  await Promise.all([fetchDolar(), fetchMarketPrices()]);
  await updateAuthUI();
  if (session && navigator.onLine) {
    await syncNow();
    await fetchSnapshotsRemote();
  }
  await captureDailySnapshot();
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }
})();

