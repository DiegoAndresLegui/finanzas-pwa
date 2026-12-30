const DB_NAME = "finanzas_pwa_db";
const DB_VERSION = 1;
const STORES = ["inversiones", "gastos", "ingresos"];

let db;
let selectedOwner = "Todos";
const state = { inversiones: [], gastos: [], ingresos: [] };

const titles = {
  inversiones: "Inversiones",
  gastos: "Gastos",
  ingresos: "Ingresos"
};

function fmt(amount, currency = "ARS") {
  const prefix = currency === "USD" ? "US$" : "$";
  return `${prefix}${Number(amount || 0).toLocaleString("es-AR", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })}`;
}

function escapeHtml(text) {
  return String(text ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const database = e.target.result;
      STORES.forEach((name) => {
        if (!database.objectStoreNames.contains(name)) {
          database.createObjectStore(name, { keyPath: "id", autoIncrement: true });
        }
      });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function getAll(storeName) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readonly");
    const req = tx.objectStore(storeName).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

function addItem(storeName, item) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    const req = tx.objectStore(storeName).add(item);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function deleteItem(storeName, id) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    const req = tx.objectStore(storeName).delete(id);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

async function reloadAll() {
  for (const name of STORES) {
    state[name] = await getAll(name);
  }
  renderAll();
}

function renderInversiones() {
  const list = state.inversiones;
  const owners = ["Todos", ...new Set(list.map((x) => x.titular))];
  if (!owners.includes(selectedOwner)) selectedOwner = "Todos";

  const filtered = selectedOwner === "Todos"
    ? list
    : list.filter((x) => x.titular === selectedOwner);

  const capital = filtered.reduce((acc, x) => acc + Number(x.invertido), 0);
  const actual = filtered.reduce((acc, x) => acc + Number(x.valorActual), 0);
  const diff = actual - capital;
  const pct = capital > 0 ? (diff / capital) * 100 : 0;

  document.getElementById("invCapital").textContent = fmt(capital);
  document.getElementById("invActual").textContent = fmt(actual);
  const resEl = document.getElementById("invResultado");
  resEl.textContent = `${diff >= 0 ? "+" : ""}${fmt(diff)} (${pct.toFixed(1)}%)`;
  resEl.className = `stat-value ${diff >= 0 ? "pos" : "neg"}`;

  const totalAll = list.reduce((acc, x) => acc + Number(x.valorActual), 0);
  const byOwner = {};
  list.forEach((x) => {
    byOwner[x.titular] = (byOwner[x.titular] || 0) + Number(x.valorActual);
  });

  const ownerSummary = document.getElementById("ownerSummary");
  const ownerEntries = Object.entries(byOwner).sort((a, b) => b[1] - a[1]);
  ownerSummary.innerHTML = ownerEntries.length
    ? ownerEntries.map(([titular, monto]) => {
        const share = totalAll > 0 ? (monto / totalAll) * 100 : 0;
        return `
          <div class="owner-row">
            <div class="owner-head">
              <strong>${escapeHtml(titular)}</strong>
              <span>${fmt(monto)} (${share.toFixed(1)}%)</span>
            </div>
            <div class="bar-bg"><div class="bar-fill" style="width:${share.toFixed(1)}%"></div></div>
          </div>
        `;
      }).join("")
    : `<p class="empty">Sin inversiones cargadas.</p>`;

  const filtersEl = document.getElementById("ownerFilters");
  filtersEl.innerHTML = owners.map((o) => `
    <button type="button" class="chip ${o === selectedOwner ? "active" : ""}" data-owner="${escapeHtml(o)}">
      ${escapeHtml(o)}
    </button>
  `).join("");

  filtersEl.querySelectorAll(".chip").forEach((btn) => {
    btn.addEventListener("click", () => {
      selectedOwner = btn.dataset.owner;
      renderInversiones();
    });
  });

  const listEl = document.getElementById("invList");
  listEl.innerHTML = filtered.length
    ? filtered.map((x) => {
        const gan = Number(x.valorActual) - Number(x.invertido);
        return `
          <div class="item">
            <div>
              <strong>${escapeHtml(x.activo)}</strong>
              <div class="item-meta">Titular: ${escapeHtml(x.titular)} · ${escapeHtml(x.moneda)}</div>
            </div>
            <div class="item-right">
              <div><strong>${fmt(x.valorActual, x.moneda)}</strong></div>
              <div class="item-meta ${gan >= 0 ? "pos" : "neg"}">${gan >= 0 ? "+" : ""}${fmt(gan, x.moneda)}</div>
              <button type="button" class="del-btn" data-store="inversiones" data-id="${x.id}">Eliminar</button>
            </div>
          </div>
        `;
      }).join("")
    : `<p class="empty">No hay inversiones para mostrar.</p>`;
}

function currentMonthPrefix() {
  return new Date().toISOString().slice(0, 7);
}

function renderMovimientos(storeName, listId, mesId, totalId) {
  const mesPrefix = currentMonthPrefix();
  const sorted = [...state[storeName]].sort((a, b) => (b.fecha || "").localeCompare(a.fecha || ""));
  const mesSum = sorted
    .filter((x) => (x.fecha || "").startsWith(mesPrefix))
    .reduce((acc, x) => acc + Number(x.monto), 0);
  const totalSum = sorted.reduce((acc, x) => acc + Number(x.monto), 0);

  document.getElementById(mesId).textContent = fmt(mesSum);
  if (totalId) document.getElementById(totalId).textContent = fmt(totalSum);

  const listEl = document.getElementById(listId);
  listEl.innerHTML = sorted.length
    ? sorted.map((x) => `
        <div class="item">
          <div>
            <strong>${escapeHtml(x.descripcion)}</strong>
            <div class="item-meta">${escapeHtml(x.categoria)} · ${escapeHtml(x.fecha)}</div>
          </div>
          <div class="item-right">
            <div><strong>${fmt(x.monto)}</strong></div>
            <button type="button" class="del-btn" data-store="${storeName}" data-id="${x.id}">Eliminar</button>
          </div>
        </div>
      `).join("")
    : `<p class="empty">Todavía no hay registros.</p>`;
  return mesSum;
}

function renderAll() {
  renderInversiones();
  const gastoMes = renderMovimientos("gastos", "gastoList", "gastoMes", "gastoTotal");
  const ingresoMes = renderMovimientos("ingresos", "ingresoList", "ingresoMes", null);
  const balance = ingresoMes - gastoMes;
  const balEl = document.getElementById("balanceMes");
  balEl.textContent = `${balance >= 0 ? "+" : ""}${fmt(balance)}`;
  balEl.className = `stat-value ${balance >= 0 ? "pos" : "neg"}`;

  document.querySelectorAll(".del-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      await deleteItem(btn.dataset.store, Number(btn.dataset.id));
      await reloadAll();
    });
  });
}

document.querySelectorAll(".tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const tab = btn.dataset.tab;
    document.querySelectorAll(".tab-btn").forEach((b) => b.classList.toggle("active", b === btn));
    document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${tab}`));
    document.getElementById("pageTitle").textContent = titles[tab];
  });
});

document.getElementById("invForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  await addItem("inversiones", {
    activo: document.getElementById("invActivo").value.trim(),
    titular: document.getElementById("invTitular").value.trim(),
    moneda: document.getElementById("invMoneda").value,
    invertido: Number(document.getElementById("invInvertido").value),
    valorActual: Number(document.getElementById("invValor").value)
  });
  e.target.reset();
  await reloadAll();
});

document.getElementById("gastoForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  await addItem("gastos", {
    descripcion: document.getElementById("gastoDesc").value.trim(),
    categoria: document.getElementById("gastoCat").value.trim(),
    monto: Number(document.getElementById("gastoMonto").value),
    fecha: document.getElementById("gastoFecha").value
  });
  e.target.reset();
  document.getElementById("gastoFecha").value = new Date().toISOString().slice(0, 10);
  await reloadAll();
});

document.getElementById("ingresoForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  await addItem("ingresos", {
    descripcion: document.getElementById("ingresoDesc").value.trim(),
    categoria: document.getElementById("ingresoCat").value.trim(),
    monto: Number(document.getElementById("ingresoMonto").value),
    fecha: document.getElementById("ingresoFecha").value
  });
  e.target.reset();
  document.getElementById("ingresoFecha").value = new Date().toISOString().slice(0, 10);
  await reloadAll();
});

document.getElementById("exportBtn").addEventListener("click", () => {
  const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `finanzas-backup-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
});

document.getElementById("importBtn").addEventListener("click", () => {
  document.getElementById("importFile").click();
});

document.getElementById("importFile").addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  const parsed = JSON.parse(await file.text());
  for (const name of STORES) {
    if (Array.isArray(parsed[name])) {
      for (const item of parsed[name]) {
        const clean = { ...item };
        delete clean.id;
        await addItem(name, clean);
      }
    }
  }
  e.target.value = "";
  await reloadAll();
});

(async function init() {
  const today = new Date().toISOString().slice(0, 10);
  document.getElementById("gastoFecha").value = today;
  document.getElementById("ingresoFecha").value = today;
  db = await openDB();
  await reloadAll();
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }
})();
