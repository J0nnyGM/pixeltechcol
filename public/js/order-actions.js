import { db, doc, getDoc, updateDoc, setDoc, Timestamp, collection, getDocs, runTransaction, serverTimestamp, writeBatch, auth, query, where, limit, functions, httpsCallable, onSnapshot } from './firebase-init.js';
import { adjustStock } from './inventory-core.js'; 
import { AdminStore } from './admin-store.js';
import { PIXELTECH_LOGO_DATA_URI } from './logo-data.js';

// --- CACHÉ DE OPTIMIZACIÓN ---
let currentOrderData = null; 
let currentOrderId = null;
let accountsCache = null;    
let editProductsCache = []; 
let isProductsSubscribed = false; 

const getEl = (id) => document.getElementById(id);
const safeSetText = (id, text) => { const el = getEl(id); if (el) el.textContent = text; };

const formatCurrency = (num) => '$ ' + Number(num).toLocaleString('es-CO');
const parseCurrency = (str) => Number(String(str).replace(/[^0-9-]/g, '')) || 0;
const normalizeText = (str) => str ? str.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "") : "";

// --- FORMATEADOR UNIVERSAL DE FECHAS DE ÓRDENES ---
export const parseOrderDate = (order, fallbackToNow = false) => {
    if (!order) return fallbackToNow ? new Date() : null;
    const candidates = [
        order.createdAt,
        order.dateCreated,
        order.date_created,
        order.created_at,
        order.timestamp,
        order.updatedAt,
        order.dispatchedAt,
        order.shippedAt
    ];

    for (const c of candidates) {
        if (!c) continue;
        if (typeof c.toDate === 'function') {
            const d = c.toDate();
            if (!isNaN(d.getTime())) return d;
        }
        if (c instanceof Date && !isNaN(c.getTime())) {
            return c;
        }
        if (typeof c === 'object') {
            const secs = c.seconds ?? c._seconds;
            if (typeof secs === 'number') {
                const d = new Date(secs * 1000);
                if (!isNaN(d.getTime())) return d;
            }
        }
        if (typeof c === 'number' && !isNaN(c) && c > 0) {
            const ms = c < 1e11 ? c * 1000 : c;
            const d = new Date(ms);
            if (!isNaN(d.getTime())) return d;
        }
        if (typeof c === 'string' && c.trim()) {
            const d = new Date(c.trim());
            if (!isNaN(d.getTime())) return d;
        }
    }
    return fallbackToNow ? new Date() : null;
};
window.parseOrderDate = parseOrderDate;

export const getOrderTimestamp = (order) => {
    const d = parseOrderDate(order, false);
    return d ? d.getTime() : 0;
};
window.getOrderTimestamp = getOrderTimestamp;

export const compareOrdersDescending = (a, b) => {
    if (!a && !b) return 0;
    if (!a) return 1;
    if (!b) return -1;

    // 1. Si ambos tienen consecutivo de remisión interno numérico, comparar directamente por remisión (mayor primero)
    const numA = Number(a.internalOrderNumber) || 0;
    const numB = Number(b.internalOrderNumber) || 0;
    if (numA > 0 && numB > 0 && numA !== numB) {
        return numB - numA;
    }

    // 2. Si no ambos tienen remisión interna, comparar por fecha/hora más reciente primero
    const timeA = getOrderTimestamp(a);
    const timeB = getOrderTimestamp(b);
    if (timeB !== timeA) {
        return timeB - timeA;
    }

    // 3. Si uno tiene remisión y el otro no (con fecha idéntica o sin fecha)
    if (numB !== numA) {
        return numB - numA;
    }

    // 4. Fallback determinista por ID descendente
    return String(b.id || '').localeCompare(String(a.id || ''));
};
window.compareOrdersDescending = compareOrdersDescending;

export const formatOrderDateStr = (order) => {
    const d = parseOrderDate(order, true);
    return d.toLocaleDateString('es-CO', {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: true
    });
};
window.formatOrderDateStr = formatOrderDateStr;

export const isNoSerial = (sn) => {
    if (!sn) return false;
    const clean = String(sn).trim().toUpperCase().replace(/[\s\-_/.]/g, '');
    return ['SINSERIAL', 'NA', 'SN', 'NINGUNO', 'NOSERIAL', 'EXENTO', 'SINSN', 'NOAPLICA'].includes(clean);
};
window.isNoSerial = isNoSerial;

export const isRegularizedSerial = (data) => {
    if (!data) return false;
    const source = (data.source || '').toUpperCase();
    const supplier = (data.supplierName || '').toLowerCase();
    return source.includes('REGULARIZADO') || supplier.includes('regularizado');
};
window.isRegularizedSerial = isRegularizedSerial;

// --- SISTEMA DE BORRADORES COMPARTIDOS DE SERIALES (SINCRONIZADO EN FIRESTORE PARA TODOS LOS EQUIPOS) ---
const DRAFT_SERIALS_KEY_PREFIX = 'pixeltech_draft_serials_';
let activeOrderDraftUnsub = null;
let lastSyncedDraftSignature = '';

function getDraftAuthorInfo() {
    const email = auth.currentUser?.email || '';
    const displayName = auth.currentUser?.displayName || (email ? email.split('@')[0] : 'Equipo');
    return { updatedBy: email || 'equipo', updatedByName: displayName };
}

function buildDraftSignature(serialsObj = {}) {
    const clean = {};
    Object.keys(serialsObj || {}).sort().forEach(k => {
        const v = String(serialsObj[k] || '').trim().toUpperCase();
        if (v) clean[k] = v;
    });
    return JSON.stringify(clean);
}

function extractCloudDraft(orderObj) {
    if (!orderObj || typeof orderObj !== 'object') return null;
    const d = orderObj.alistamientoDraft;
    if (!d || typeof d !== 'object') return null;
    const serials = (d.serials && typeof d.serials === 'object') ? d.serials : {};
    const nonEmptyCount = Object.values(serials).filter(v => String(v || '').trim() !== '').length;
    if (nonEmptyCount <= 0) return null;
    return {
        orderId: orderObj.id || d.orderId || '',
        serials,
        count: nonEmptyCount,
        savedAt: Number(d.updatedAt || d.savedAt || 0) || Date.now(),
        updatedBy: d.updatedBy || '',
        updatedByName: d.updatedByName || (d.updatedBy ? String(d.updatedBy).split('@')[0] : 'Equipo'),
        source: 'cloud'
    };
}

function findCachedOrderById(orderId) {
    if (!orderId) return null;
    if (currentOrderData && currentOrderData.id === orderId) return currentOrderData;
    if (Array.isArray(window.adminOrdersCache)) {
        const found = window.adminOrdersCache.find(x => x && x.id === orderId);
        if (found) return found;
    }
    return null;
}

export function detachActiveOrderDraftListener() {
    if (activeOrderDraftUnsub) {
        try { activeOrderDraftUnsub(); } catch (e) {}
        activeOrderDraftUnsub = null;
    }
}

export function pruneOldDraftSerials() {
    try {
        const now = Date.now();
        const maxAge = 7 * 24 * 60 * 60 * 1000; // 7 dias de vigencia para respaldo local
        for (let i = localStorage.length - 1; i >= 0; i--) {
            const key = localStorage.key(i);
            if (key && key.startsWith(DRAFT_SERIALS_KEY_PREFIX)) {
                try {
                    const data = JSON.parse(localStorage.getItem(key));
                    if (data && data.savedAt && (now - data.savedAt > maxAge)) {
                        localStorage.removeItem(key);
                    }
                } catch(e) {
                    localStorage.removeItem(key);
                }
            }
        }
    } catch(e) {}
}

export function getDraftSerials(orderId, orderObj = null) {
    if (!orderId) return null;

    // 1. Priorizar borrador compartido en Firestore (visible en todos los equipos)
    const targetOrder = orderObj || findCachedOrderById(orderId);
    const cloudDraft = extractCloudDraft(targetOrder);
    if (cloudDraft) return cloudDraft;

    // 2. Respaldo local (por si se inicio sin conexion o antes de sincronizar)
    try {
        const raw = localStorage.getItem(`${DRAFT_SERIALS_KEY_PREFIX}${orderId}`);
        if (!raw) return null;
        const data = JSON.parse(raw);
        if (data.savedAt && (Date.now() - data.savedAt > 7 * 24 * 60 * 60 * 1000)) {
            localStorage.removeItem(`${DRAFT_SERIALS_KEY_PREFIX}${orderId}`);
            return null;
        }
        const serials = (data.serials && typeof data.serials === 'object') ? data.serials : {};
        const count = Object.values(serials).filter(v => String(v || '').trim() !== '').length;
        if (count <= 0) return null;
        return { ...data, serials, count, source: 'local' };
    } catch(e) {
        console.warn("Error leyendo borrador de seriales:", e);
        return null;
    }
}

export function getDraftSerialsInfo(orderOrId) {
    if (!orderOrId) return { hasDraft: false, count: 0, updatedByName: '', source: null };
    const isObj = typeof orderOrId === 'object';
    const orderId = isObj ? orderOrId.id : orderOrId;
    const draft = getDraftSerials(orderId, isObj ? orderOrId : null);
    if (!draft || draft.count <= 0) {
        return { hasDraft: false, count: 0, updatedByName: '', source: null };
    }
    return {
        hasDraft: true,
        count: draft.count,
        updatedByName: draft.updatedByName || '',
        savedAt: draft.savedAt || 0,
        source: draft.source || 'cloud'
    };
}

export function hasDraftSerials(orderOrId) {
    return getDraftSerialsInfo(orderOrId).hasDraft;
}

export async function saveDraftSerials(orderId, options = {}) {
    if (!orderId) return;
    const { syncCloud = true, forceCloud = false } = options || {};
    try {
        const inputs = document.querySelectorAll('.sn-input');
        if (!inputs || inputs.length === 0) return;

        // No guardar borrador sobre ordenes bloqueadas (despachadas/canceladas/etc.)
        if (inputs[0].hasAttribute('readonly')) return;

        const serials = {};
        let count = 0;

        inputs.forEach(inp => {
            const itemIdx = inp.getAttribute('data-item-index');
            const unitIdx = inp.getAttribute('data-unit-index');
            const val = (inp.value || '').trim().toUpperCase().replace(/[\/\\;\s]+$/, '');
            if (itemIdx !== null && unitIdx !== null) {
                if (val) {
                    serials[`${itemIdx}_${unitIdx}`] = val;
                    count++;
                }
            }
        });

        const author = getDraftAuthorInfo();
        const nowMs = Date.now();

        // Respaldo instantaneo en localStorage
        if (count > 0) {
            localStorage.setItem(`${DRAFT_SERIALS_KEY_PREFIX}${orderId}`, JSON.stringify({
                orderId,
                savedAt: nowMs,
                count,
                serials,
                ...author
            }));
        } else {
            localStorage.removeItem(`${DRAFT_SERIALS_KEY_PREFIX}${orderId}`);
        }

        if (!syncCloud) {
            updateDraftUI(orderId, count > 0, count, { status: 'local', updatedByName: author.updatedByName });
            return;
        }

        const nextSig = buildDraftSignature(serials);
        if (!forceCloud && nextSig === lastSyncedDraftSignature) {
            updateDraftUI(orderId, count > 0, count, { status: 'synced', updatedByName: author.updatedByName });
            return;
        }

        const prevSig = lastSyncedDraftSignature;
        lastSyncedDraftSignature = nextSig;
        updateDraftUI(orderId, count > 0, count, { status: 'saving', updatedByName: author.updatedByName });

        const draftPayload = count > 0
            ? {
                serials,
                count,
                updatedAt: nowMs,
                updatedBy: author.updatedBy,
                updatedByName: author.updatedByName
            }
            : null;

        try {
            await updateDoc(doc(db, "orders", orderId), {
                alistamientoDraft: draftPayload
            });
            if (currentOrderData && currentOrderData.id === orderId) {
                currentOrderData.alistamientoDraft = draftPayload;
            }
            if (typeof notifyOrderPatchedLocally === 'function') {
                notifyOrderPatchedLocally(orderId, { alistamientoDraft: draftPayload });
            }
            updateDraftUI(orderId, count > 0, count, { status: 'synced', updatedByName: author.updatedByName });
        } catch (cloudErr) {
            // Permitir reintento en el siguiente cambio de casilla si fallo red
            lastSyncedDraftSignature = prevSig;
            console.warn("Error sincronizando borrador compartido en Firestore:", cloudErr);
            updateDraftUI(orderId, count > 0, count, { status: 'error', updatedByName: author.updatedByName });
        }
    } catch(e) {
        console.warn("Error guardando borrador de seriales:", e);
    }
}

export async function clearDraftSerials(orderId, options = {}) {
    if (!orderId) return;
    const { syncCloud = false } = options || {};
    try {
        localStorage.removeItem(`${DRAFT_SERIALS_KEY_PREFIX}${orderId}`);
        if (currentOrderId === orderId) {
            lastSyncedDraftSignature = buildDraftSignature({});
            updateDraftUI(orderId, false, 0);
        }
        if (currentOrderData && currentOrderData.id === orderId) {
            currentOrderData.alistamientoDraft = null;
        }
        if (syncCloud) {
            await updateDoc(doc(db, "orders", orderId), { alistamientoDraft: null });
            if (typeof notifyOrderPatchedLocally === 'function') {
                notifyOrderPatchedLocally(orderId, { alistamientoDraft: null });
            }
        }
    } catch(e) {
        console.warn("Error limpiando borrador de seriales:", e);
    }
}

export async function discardDraftSerials(orderId) {
    if (!orderId) return;
    if (!confirm("¿Deseas descartar el borrador compartido de seriales para este pedido en todos los equipos y empezar de nuevo?")) return;
    await clearDraftSerials(orderId, { syncCloud: true });
    showActionToast("Borrador compartido de seriales descartado en todos los equipos.", "info");
    if (typeof window.viewOrderDetail === 'function') {
        window.viewOrderDetail(orderId);
    }
}

function attachActiveOrderDraftListener(orderId) {
    detachActiveOrderDraftListener();
    if (!orderId) return;

    let isFirstEmission = true;
    activeOrderDraftUnsub = onSnapshot(doc(db, "orders", orderId), (snap) => {
        if (currentOrderId !== orderId) {
            detachActiveOrderDraftListener();
            return;
        }
        const modal = getEl('order-modal');
        if (!modal || modal.classList.contains('hidden')) {
            detachActiveOrderDraftListener();
            return;
        }
        if (!snap.exists()) return;

        const liveOrder = { id: snap.id, ...snap.data() };
        currentOrderData = liveOrder;
        window.currentOrderData = liveOrder;

        if (isFirstEmission) {
            isFirstEmission = false;
            return;
        }

        // Si otro equipo despacho, cancelo o completo la orden mientras estaba abierta
        const nowLocked = ['DESPACHADO', 'ENTREGADO', 'CANCELADO', 'RECHAZADO', 'DEVUELTO', 'DEVOLUCION_PARCIAL'].includes(liveOrder.status);
        if (nowLocked) {
            detachActiveOrderDraftListener();
            clearDraftSerials(orderId, { syncCloud: false });
            showActionToast(`Este pedido cambio a ${liveOrder.status} desde otro equipo.`, "warning");
            return;
        }

        const remoteDraft = extractCloudDraft(liveOrder);
        const remoteSerials = remoteDraft?.serials || {};
        const remoteSig = buildDraftSignature(remoteSerials);

        if (remoteSig === lastSyncedDraftSignature) return;

        const allInputs = Array.from(document.querySelectorAll('.sn-input'));
        if (allInputs.length === 0) return;

        let changedAnyInput = false;
        allInputs.forEach(inp => {
            if (document.activeElement === inp || inp.hasAttribute('readonly')) return;
            const itemIdx = inp.getAttribute('data-item-index');
            const unitIdx = inp.getAttribute('data-unit-index');
            const key = `${itemIdx}_${unitIdx}`;
            const serverSaved = (liveOrder.items?.[Number(itemIdx)]?.sns?.[Number(unitIdx)]) || '';
            const nextVal = remoteSerials[key] !== undefined ? remoteSerials[key] : serverSaved;
            if ((inp.value || '').trim().toUpperCase() !== String(nextVal || '').trim().toUpperCase()) {
                inp.value = nextVal || '';
                const noSn = isNoSerial(inp.value);
                if (noSn) {
                    inp.classList.add('bg-amber-50', 'text-amber-800', 'border-amber-300');
                    inp.classList.remove('bg-white', 'text-brand-black', 'border-gray-200');
                } else {
                    inp.classList.remove('bg-amber-50', 'text-amber-800', 'border-amber-300');
                    inp.classList.add('bg-white', 'text-brand-black', 'border-gray-200');
                }
                changedAnyInput = true;
            }
        });

        lastSyncedDraftSignature = remoteSig;

        if (remoteDraft && remoteDraft.count > 0) {
            localStorage.setItem(`${DRAFT_SERIALS_KEY_PREFIX}${orderId}`, JSON.stringify(remoteDraft));
            updateDraftUI(orderId, true, remoteDraft.count, {
                status: 'synced',
                updatedByName: remoteDraft.updatedByName
            });
            if (changedAnyInput) {
                showActionToast(`Borrador actualizado en vivo (${remoteDraft.count} seriales) por ${remoteDraft.updatedByName || 'otro equipo'}.`, "info", 2500);
            }
        } else {
            localStorage.removeItem(`${DRAFT_SERIALS_KEY_PREFIX}${orderId}`);
            updateDraftUI(orderId, false, 0);
        }
    }, (err) => {
        console.warn("Aviso en escucha de borrador compartido:", err);
    });
}

export function closeOrderModal() {
    if (currentOrderId) {
        saveDraftSerials(currentOrderId, { syncCloud: true });
    }
    detachActiveOrderDraftListener();
    const modal = getEl('order-modal');
    if (modal) modal.classList.add('hidden');
}

function updateDraftUI(orderId, hasDraft, count = 0, meta = {}) {
    const banner = document.getElementById('draft-serials-banner');
    if (!banner) return;
    if (hasDraft && count > 0) {
        banner.classList.remove('hidden');
        banner.className = 'px-5 py-2.5 bg-cyan-500/10 border-b border-cyan-500/20 flex items-center justify-between flex-wrap gap-2 animate-fadeIn';
        const textEl = document.getElementById('draft-banner-text');
        const countEl = document.getElementById('draft-banner-count');
        const syncEl = document.getElementById('draft-banner-sync');
        const authorTxt = meta.updatedByName ? ` • por ${meta.updatedByName}` : '';

        if (textEl) {
            if (meta.status === 'saving') textEl.textContent = 'Guardando borrador compartido...';
            else if (meta.status === 'error') textEl.textContent = 'Guardado local (sin conexion a nube)';
            else if (meta.status === 'local') textEl.textContent = 'Editando casilla (se sincroniza al cambiar)';
            else textEl.textContent = 'Borrador compartido sincronizado';
        }
        if (countEl) countEl.textContent = `(${count} serial${count > 1 ? 'es' : ''}${authorTxt})`;
        if (syncEl) {
            if (meta.status === 'saving') {
                syncEl.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin text-brand-cyan"></i> Sincronizando...';
            } else if (meta.status === 'error') {
                syncEl.innerHTML = '<i class="fa-solid fa-triangle-exclamation text-amber-500"></i> Respaldo local';
            } else {
                syncEl.innerHTML = '<i class="fa-solid fa-cloud-check text-emerald-600"></i> Visible en todos los equipos';
            }
        }
    } else {
        banner.classList.add('hidden');
    }
}

// Ejecutar limpieza preventiva de borradores locales antiguos al cargar modulo
pruneOldDraftSerials();

export async function getAvailableSerialsForItem(item) {
    if (!item?.id) return [];
    try {
        const q = query(
            collection(db, "product_serials"),
            where("productId", "==", item.id),
            where("status", "==", "AVAILABLE")
        );
        const snap = await getDocs(q);
        let docs = snap.docs.map(d => ({ id: d.id, ...d.data() }));
        if (item.color) {
            docs = docs.filter(d => !d.color || d.color.toUpperCase() === item.color.toUpperCase());
        }
        if (item.capacity) {
            docs = docs.filter(d => !d.capacity || d.capacity.toUpperCase() === item.capacity.toUpperCase());
        }
        return docs;
    } catch (e) {
        console.warn("Error consultando seriales disponibles:", e);
        return [];
    }
}
window.getAvailableSerialsForItem = getAvailableSerialsForItem;

window.toggleItemNoSerial = (idx) => {
    const inputs = Array.from(document.querySelectorAll(`.sn-input[data-item-index="${idx}"]`));
    if (!inputs || inputs.length === 0) return;

    const allCurrentlyNoSerial = inputs.every(inp => isNoSerial(inp.value));

    // Si ya estaban marcados como SIN-SERIAL, los limpiamos
    if (allCurrentlyNoSerial) {
        inputs.forEach(inp => {
            inp.value = '';
            inp.classList.remove('bg-amber-50', 'text-amber-800', 'border-amber-300');
            inp.classList.add('bg-white', 'text-brand-black', 'border-gray-200');
        });
        const lbl = document.getElementById(`label-noserial-${idx}`);
        if (lbl) lbl.textContent = 'Marcar Sin Serial (N/A)';
    } else {
        const totalUnits = inputs.length;
        let count = totalUnits;

        if (totalUnits > 1) {
            const ans = prompt(
                `¿Cuántas unidades (de las ${totalUnits}) deseas marcar SIN SERIAL? (1 a ${totalUnits}):`,
                totalUnits
            );
            if (ans === null) return;
            count = parseInt(ans, 10);
            if (isNaN(count) || count < 1) count = 1;
            if (count > totalUnits) count = totalUnits;
        }

        let marked = 0;
        // 1. Priorizar campos vacíos o ya sin serial
        for (let i = 0; i < inputs.length && marked < count; i++) {
            if (!inputs[i].value.trim() || isNoSerial(inputs[i].value)) {
                inputs[i].value = 'SIN-SERIAL';
                inputs[i].classList.remove('bg-white', 'text-brand-black', 'border-gray-200');
                inputs[i].classList.add('bg-amber-50', 'text-amber-800', 'border-amber-300');
                marked++;
            }
        }
        // 2. Si aún falta por marcar, completar desde las últimas unidades
        for (let i = inputs.length - 1; i >= 0 && marked < count; i--) {
            if (inputs[i].value !== 'SIN-SERIAL') {
                inputs[i].value = 'SIN-SERIAL';
                inputs[i].classList.remove('bg-white', 'text-brand-black', 'border-gray-200');
                inputs[i].classList.add('bg-amber-50', 'text-amber-800', 'border-amber-300');
                marked++;
            }
        }

        const allNowNoSerial = inputs.every(inp => isNoSerial(inp.value));
        const lbl = document.getElementById(`label-noserial-${idx}`);
        if (lbl) lbl.textContent = allNowNoSerial ? 'Quitar Sin Serial' : 'Marcar Sin Serial (N/A)';
    }

    if (currentOrderId) saveDraftSerials(currentOrderId);
};

// --- SISTEMA DE TOAST HUD NO BLOQUEANTE ---
export function showActionToast(msg, type = 'info', duration = 3500) {
    let container = document.getElementById('action-toast-container');
    if (!container) {
        container = document.createElement('div');
        container.id = 'action-toast-container';
        container.className = 'fixed top-5 right-5 z-[99999] flex flex-col gap-2.5 pointer-events-none max-w-md w-full px-4';
        document.body.appendChild(container);
    }

    const toast = document.createElement('div');
    const isError = type === 'error' || msg.includes('') || msg.includes('') || msg.toLowerCase().includes('error');
    const isSuccess = type === 'success' || msg.includes('') || msg.includes('');

    const bgClass = isError 
        ? 'bg-slate-900 text-red-200 border-red-500/50 shadow-red-950/40' 
        : (isSuccess ? 'bg-slate-900 text-emerald-200 border-emerald-500/50 shadow-emerald-950/40' : 'bg-slate-900 text-slate-100 border-slate-700 shadow-black/40');
    
    const icon = isError 
        ? '<i class="fa-solid fa-triangle-exclamation text-red-400 text-base shrink-0 mt-0.5"></i>' 
        : (isSuccess ? '<i class="fa-solid fa-circle-check text-emerald-400 text-base shrink-0 mt-0.5"></i>' : '<i class="fa-solid fa-circle-info text-cyan-400 text-base shrink-0 mt-0.5"></i>');

    const cleanMsg = msg.replace(/^[]\s*/, '');

    toast.className = `pointer-events-auto flex items-start gap-3 p-4 rounded-2xl shadow-2xl border ${bgClass} text-xs font-bold leading-snug transition-all duration-200 transform -translate-y-2 opacity-0`;
    toast.innerHTML = `
        ${icon}
        <div class="flex-1 whitespace-pre-line text-white">${cleanMsg}</div>
        <button class="text-gray-400 hover:text-white transition ml-2 text-base leading-none shrink-0">&times;</button>
    `;

    const closeBtn = toast.querySelector('button');
    if (closeBtn) {
        closeBtn.onclick = () => {
            toast.classList.add('opacity-0', '-translate-y-2');
            setTimeout(() => toast.remove(), 250);
        };
    }

    container.appendChild(toast);
    requestAnimationFrame(() => {
        toast.classList.remove('opacity-0', '-translate-y-2');
    });

    setTimeout(() => {
        if (toast.parentElement) {
            toast.classList.add('opacity-0', '-translate-y-2');
            setTimeout(() => toast.remove(), 250);
        }
    }, duration);
}
window.showActionToast = showActionToast;

async function loadAccountsCached() {
    if (accountsCache) return accountsCache;
    try {
        const snap = await getDocs(collection(db, "accounts"));
        accountsCache = [];
        snap.forEach(doc => accountsCache.push({ id: doc.id, ...doc.data() }));
        return accountsCache;
    } catch (e) {
        console.error("Error cache cuentas:", e);
        return [];
    }
}

// ==========================================================================
// 1. VER DETALLE DE LA ORDEN
// ==========================================================================
export async function viewOrderDetail(orderId) {
    detachActiveOrderDraftListener();
    lastSyncedDraftSignature = '';
    currentOrderId = orderId;
    window.currentOrderId = orderId;
    currentOrderData = null; 
    window.currentOrderData = null;
    const modal = getEl('order-modal');
    
    try {
        let isAdmin = false;
        let canLinkProduct = false;
        if (auth.currentUser) {
            const uDoc = await getDoc(doc(db, "users", auth.currentUser.uid));
            if (uDoc.exists()) {
                const uRole = uDoc.data().role;
                if (['admin', 'administrador', 'developer'].includes(uRole)) isAdmin = true;
                if (['admin', 'administrador', 'developer', 'ventas'].includes(uRole)) canLinkProduct = true;
            }
        }

        const snap = await getDoc(doc(db, "orders", orderId));
        if (!snap.exists()) return;
        const o = snap.data();
        currentOrderData = { id: snap.id, ...o };
        window.currentOrderData = currentOrderData;

        // Asegurar catalogo local en memoria para resolucion de SKUs
        if (!editProductsCache || editProductsCache.length === 0) {
            try {
                const pSnap = await getDocs(collection(db, "products"));
                editProductsCache = pSnap.docs.map(d => ({ id: d.id, ...d.data() }));
            } catch (pErr) {}
        }

        const isML = Boolean(
            (o.source && o.source.startsWith('MERCADOLIBRE')) || 
            o.channel === 'MERCADOLIBRE' || 
            (o.paymentMethod && o.paymentMethod.startsWith('MERCADOLIBRE')) || 
            String(orderId).startsWith('ML-') || 
            String(orderId).startsWith('ML2-') || 
            String(orderId).startsWith('ML3-') || 
            Boolean(o.mlOrderId)
        );

        const isFull = Boolean(o.isFull || o.isMlFull || o.logisticType === 'fulfillment' || o.shippingType === 'FULL');
        const isFlex = Boolean(
            o.shippingType === 'FLEX' ||
            o.logisticType === 'self_service' ||
            (Number(o.mlShippingBonus) > 0) ||
            o.shippingCarrier === 'DESPACHOBOGOTA' ||
            o.shippingData?.carrier === 'DESPACHOBOGOTA' ||
            o.trackingNumber === 'urban' ||
            o.shippingMethod === 'self_service'
        );

        // Enlazar a catalogo local o pedir SKU SOLO aplica para pedidos originados en MercadoLibre
        canLinkProduct = canLinkProduct && isML;

        const isWeb = o.source === 'TIENDA' || o.source === 'TIENDA_WEB';
        const iconContainer = getEl('modal-source-icon');
        if (iconContainer) {
            if (isML) {
                iconContainer.innerHTML = '<i class="fa-solid fa-handshake"></i>';
                iconContainer.className = 'w-16 h-16 bg-[#FFE600]/20 text-yellow-800 rounded-2xl flex items-center justify-center text-2xl shadow-sm border border-yellow-300';
            } else if (isWeb) {
                iconContainer.innerHTML = '<i class="fa-solid fa-globe"></i>';
                iconContainer.className = 'w-16 h-16 bg-white rounded-2xl flex items-center justify-center text-2xl shadow-sm border border-gray-100 text-brand-cyan';
            } else {
                iconContainer.innerHTML = '<i class="fa-solid fa-store"></i>';
                iconContainer.className = 'w-16 h-16 bg-white rounded-2xl flex items-center justify-center text-2xl shadow-sm border border-gray-100 text-brand-black';
            }
        }

        safeSetText('modal-order-id', `#${o.internalOrderNumber || snap.id.slice(0, 8).toUpperCase()}`);
        safeSetText('modal-order-date', formatOrderDateStr(o));

        const isPendingCancelAction = o.status !== 'CANCELADO' && !o.cancellationConfirmed && (o.cancellationPendingConfirm === true || o.status === 'CANCELACION_PENDIENTE');

        const badge = getEl('modal-order-status-badge');
        if (badge) {
            let bText = o.status || 'PENDIENTE';
            let bClass = 'bg-yellow-100 text-yellow-700 border-yellow-200';
            if (isPendingCancelAction && !isFull) {
                bText = 'CANCELACION EN ML';
                bClass = 'bg-rose-600 text-white border-rose-700 animate-pulse font-black shadow-md';
            } else if (o.status === 'ALISTADO') bClass = 'bg-blue-100 text-blue-700 border-blue-200';
            else if (o.status === 'DESPACHADO') bClass = 'bg-slate-800 text-white border-slate-900';
            else if (o.status === 'PAGADO') bClass = 'bg-green-100 text-green-700 border-green-200'; 
            else if (o.status === 'DEVOLUCION_PARCIAL') bClass = 'bg-orange-100 text-orange-700 border-orange-200';
            else if (o.status === 'DEVUELTO') bClass = 'bg-purple-100 text-purple-700 border-purple-200';
            else if (['CANCELADO', 'RECHAZADO'].includes(o.status) || (isFull && isPendingCancelAction)) {
                bText = 'CANCELADO';
                bClass = 'bg-red-100 text-red-700 border-red-200';
            }

            let extraShippingBadge = '';
            if (isFull) {
                extraShippingBadge = '<span class="ml-2 px-2 py-0.5 rounded-full text-[9px] font-black uppercase bg-emerald-600 text-white shadow-2xs tracking-wider">FULL</span>';
            } else if (isFlex) {
                extraShippingBadge = '<span class="ml-2 px-2 py-0.5 rounded-full text-[9px] font-black uppercase bg-sky-600 text-white shadow-2xs tracking-wider inline-flex items-center gap-1"><i class="fa-solid fa-bolt text-[8px]"></i> FLEX</span>';
            }

            badge.innerHTML = `${bText}${extraShippingBadge}`;
            badge.className = `px-3 py-1 rounded-full text-[10px] font-black uppercase border ${bClass} inline-flex items-center`;
        }

        const paymentSection = getEl('modal-payment-info');
        if (paymentSection) {
            const methods = {
                'MERCADOPAGO': { label: 'MercadoPago', icon: 'fa-regular fa-credit-card', color: 'text-blue-500' },
                'ONLINE': { label: 'MercadoPago', icon: 'fa-regular fa-credit-card', color: 'text-blue-500' }, 
                'CONTRAENTREGA': { label: 'Contra Entrega', icon: 'fa-solid fa-truck-fast', color: 'text-brand-black' },
                'COD': { label: 'Contra Entrega', icon: 'fa-solid fa-truck-fast', color: 'text-brand-black' }, 
                'ADDI': { label: 'Crédito ADDI', icon: 'fa-solid fa-hand-holding-dollar', color: 'text-[#00D6D6]' },
                'SISTECREDITO': { label: 'Sistecrédito', icon: 'fa-solid fa-money-check-dollar', color: 'text-emerald-500' },
                'PSE': { label: 'Pago con PSE', icon: 'fa-solid fa-building-columns', color: 'text-blue-600' },
                'MERCADOLIBRE': { label: `MercadoLibre (${(window.mlStoreNames && window.mlStoreNames[1]) || 'Tienda 1'})`, icon: 'fa-solid fa-handshake', color: 'text-yellow-600' },
                'MERCADOLIBRE_STORE2': { label: `MercadoLibre (${(window.mlStoreNames && window.mlStoreNames[2]) || 'Tienda 2'})`, icon: 'fa-solid fa-handshake', color: 'text-yellow-600' },
                'MERCADOLIBRE_2': { label: `MercadoLibre (${(window.mlStoreNames && window.mlStoreNames[2]) || 'Tienda 2'})`, icon: 'fa-solid fa-handshake', color: 'text-yellow-600' },
                'MERCADOLIBRE_STORE3': { label: `MercadoLibre (${(window.mlStoreNames && window.mlStoreNames[3]) || 'Tienda 3'})`, icon: 'fa-solid fa-handshake', color: 'text-yellow-600' },
                'MERCADOLIBRE_3': { label: `MercadoLibre (${(window.mlStoreNames && window.mlStoreNames[3]) || 'Tienda 3'})`, icon: 'fa-solid fa-handshake', color: 'text-yellow-600' },
                'MANUAL': { label: 'Venta Manual', icon: 'fa-solid fa-cash-register', color: 'text-gray-500' }
            };
            const methodKey = (o.paymentMethod || 'MANUAL').toUpperCase();
            const mInfo = methods[methodKey] || (isML ? methods['MERCADOLIBRE'] : methods['MANUAL']);
            const isPaid = o.paymentStatus === 'PAID' || o.status === 'PAGADO'; 
            const statusHtml = isPaid ? `<span class="px-2 py-1 rounded bg-green-50 text-green-600 border border-green-100 text-[9px] font-black uppercase"><i class="fa-solid fa-check"></i> Pagado</span>` : `<span class="px-2 py-1 rounded bg-orange-50 text-orange-600 border border-orange-100 text-[9px] font-black uppercase"><i class="fa-regular fa-clock"></i> Pendiente</span>`;
            
            // Tarjeta de Desglose Financiero exclusivo de MercadoLibre
            let mlBreakdownHtml = '';
            if (isML) {
                let stNum = 1;
                if (o.source === 'MERCADOLIBRE_STORE2' || o.source === 'MERCADOLIBRE_2' || o.mlStore === 2 || String(orderId).startsWith('ML2-')) stNum = 2;
                else if (o.source === 'MERCADOLIBRE_STORE3' || o.source === 'MERCADOLIBRE_3' || o.mlStore === 3 || String(orderId).startsWith('ML3-')) stNum = 3;
                const mlStoreLabel = (window.mlStoreNames && window.mlStoreNames[stNum]) ? window.mlStoreNames[stNum] : `Tienda ${stNum}`;

                const gross = Number(o.grossTotal) || Number(o.total) || 0;
                const fee = Number(o.mlFee) || 0;
                const taxes = Number(o.mlTaxes) || 0;
                const shipping = Number(o.mlShipping) || 0;
                const bonus = Number(o.mlShippingBonus) || 0;
                const net = Number(o.netAmount) || Number(o.total) || 0;

                let valBadgeHtml = '';
                if (o.mlNeedsSecondValidation) {
                    valBadgeHtml = `
                        <div class="mt-2.5 p-2 rounded-lg bg-amber-100/90 border border-amber-300 text-[10px] text-amber-900 font-bold flex items-center justify-between">
                            <span class="flex items-center gap-1.5"><i class="fa-solid fa-clock text-amber-600"></i> Validacion Inicial (1/2). Revalidacion automatica en 5 min.</span>
                            <span class="text-[9px] uppercase px-1.5 py-0.5 rounded bg-amber-200 border border-amber-400 font-mono">1/2</span>
                        </div>
                    `;
                } else if (o.mlValidationCount >= 2) {
                    valBadgeHtml = `
                        <div class="mt-2.5 p-2 rounded-lg bg-emerald-100/90 border border-emerald-300 text-[10px] text-emerald-900 font-bold flex items-center justify-between">
                            <span class="flex items-center gap-1.5"><i class="fa-solid fa-circle-check text-emerald-600"></i> Validado 2 veces con MercadoLibre (Valores exactos y liquidados)</span>
                            <span class="text-[9px] uppercase px-1.5 py-0.5 rounded bg-emerald-200 border border-emerald-400 font-black">OK 2/2</span>
                        </div>
                    `;
                }

                mlBreakdownHtml = `
                    <div class="mt-3 p-3.5 rounded-xl bg-amber-50/90 border border-amber-200 text-xs">
                        <div class="flex items-center justify-between font-black text-amber-900 mb-2 border-b border-amber-200/80 pb-1.5">
                            <span class="flex items-center gap-1.5 text-xs uppercase tracking-wider"><i class="fa-solid fa-handshake text-yellow-600"></i> Liquidación MercadoLibre (${mlStoreLabel})</span>
                            <button type="button" onclick="window.recalcMLFinances('${orderId}')" id="btn-recalc-ml-${orderId}" class="text-[9px] font-black text-amber-900 hover:text-black bg-amber-200 hover:bg-amber-300 px-2 py-0.5 rounded-md border border-amber-300 transition flex items-center gap-1 active:scale-95 cursor-pointer uppercase tracking-wider shadow-2xs" title="Consultar a la API de MercadoLibre para actualizar comisiones y deducciones exactas">
                                <i class="fa-solid fa-rotate text-[8px]"></i> Recalcular
                            </button>
                        </div>
                        <div class="space-y-1.5 text-slate-700">
                            <div class="flex justify-between font-semibold">
                                <span>Venta Bruta (Pagado en ML):</span>
                                <span class="font-bold text-brand-black">$${gross.toLocaleString('es-CO')}</span>
                            </div>
                            <div class="flex justify-between text-red-600 font-medium">
                                <span>Comisión ML (Sale Fee):</span>
                                <span>-$${fee.toLocaleString('es-CO')}</span>
                            </div>
                            ${taxes > 0 ? `
                            <div class="flex justify-between text-red-600 font-medium">
                                <span>Retenciones (Retefuente / ICA):</span>
                                <span>-$${taxes.toLocaleString('es-CO')}</span>
                            </div>` : ''}
                            ${shipping > 0 ? `
                            <div class="flex justify-between text-red-600 font-medium">
                                <span>Costo Envío Vendedor:</span>
                                <span>-$${shipping.toLocaleString('es-CO')}</span>
                            </div>` : ''}
                            ${bonus > 0 ? `
                            <div class="flex justify-between text-emerald-700 font-medium">
                                <span>Bonificación Envío Flex:</span>
                                <span>+$${bonus.toLocaleString('es-CO')}</span>
                            </div>` : ''}
                            <div class="border-t border-amber-200 pt-1.5 flex justify-between font-black text-brand-black text-sm">
                                <span>Neto Liquidado en Cuenta:</span>
                                <span class="text-emerald-700 font-black">$${net.toLocaleString('es-CO')}</span>
                            </div>
                        </div>
                        ${valBadgeHtml}
                    </div>
                `;
            }

            let cancelBannerHtml = '';
            if (isPendingCancelAction && !isFull) {
                cancelBannerHtml = `
                    <div class="mb-4 p-4 rounded-2xl bg-rose-50 border-2 border-rose-500 text-rose-950 shadow-md animate-in fade-in">
                        <div class="flex items-center justify-between border-b border-rose-200 pb-2 mb-2">
                            <div class="flex items-center gap-2">
                                <i class="fa-solid fa-triangle-exclamation text-rose-600 text-base"></i>
                                <span class="font-black text-xs uppercase text-rose-700 tracking-wider">Alerta: Cancelado en MercadoLibre</span>
                            </div>
                            <span class="text-[9px] font-black uppercase bg-rose-600 text-white px-2.5 py-0.5 rounded-full shadow-2xs">Retener Paquete</span>
                        </div>
                        <p class="text-xs text-rose-900 font-semibold mb-3">
                            ${o.cancellationReason || 'El comprador o MercadoLibre cancelaron esta orden. Verifica en bodega antes de despachar.'}
                        </p>
                        <div class="flex flex-wrap gap-2">
                            <button type="button" onclick="window.confirmOrderCancellation('${orderId}')" class="px-3.5 py-2 bg-rose-600 hover:bg-rose-700 text-white font-black text-xs uppercase tracking-wider rounded-xl shadow transition flex items-center gap-1.5 active:scale-95 cursor-pointer">
                                <i class="fa-solid fa-hand"></i> Confirmar Retencion en Bodega (Cancelar y Liberar Seriales)
                            </button>
                            <button type="button" onclick="window.reportCancellationConflict('${orderId}')" class="px-3 py-2 bg-white hover:bg-rose-100 text-rose-700 border border-rose-300 font-bold text-xs uppercase tracking-wider rounded-xl transition flex items-center gap-1.5 active:scale-95 cursor-pointer">
                                <i class="fa-solid fa-truck-fast"></i> Ya fue entregado (Reportar conflicto)
                            </button>
                        </div>
                    </div>
                `;
            }

            let fullBannerHtml = '';
            if (isFull) {
                const isPendingFullCancel = isPendingCancelAction;
                const isCancelledFull = o.status === 'CANCELADO' || isPendingFullCancel || o.mlCancelled;
                fullBannerHtml = `
                    <div class="mb-4 p-4 rounded-2xl ${isCancelledFull ? 'bg-amber-50 border border-amber-300 text-amber-950' : 'bg-emerald-50 border border-emerald-300 text-emerald-950'} shadow-sm flex items-center justify-between flex-wrap gap-3">
                        <div class="flex items-center gap-3">
                            <div class="w-10 h-10 rounded-xl ${isCancelledFull ? 'bg-amber-600' : 'bg-emerald-600'} text-white flex items-center justify-center text-lg font-black shrink-0">
                                <i class="fa-solid ${isCancelledFull ? 'fa-ban' : 'fa-truck-ramp-box'}"></i>
                            </div>
                            <div>
                                <div class="flex items-center gap-2">
                                    <span class="${isCancelledFull ? 'bg-amber-600' : 'bg-emerald-600'} text-white text-[9px] font-black px-2 py-0.5 rounded shadow-2xs uppercase tracking-wider">FULL</span>
                                    <span class="font-black text-xs uppercase ${isCancelledFull ? 'text-amber-900' : 'text-emerald-900'} tracking-wider">${isCancelledFull ? 'Mercado Envíos Full - Cancelado en ML' : 'Mercado Envíos Full'}</span>
                                </div>
                                <p class="text-[11px] ${isCancelledFull ? 'text-amber-800' : 'text-emerald-800'} font-medium mt-0.5">
                                    ${isCancelledFull 
                                        ? 'Venta cancelada gestionada 100% por Mercado Libre Full. El stock y la devolución son administrados por Mercado Libre (no afecta inventario de bodega).' 
                                        : 'Despachado directamente desde el centro de distribución de MercadoLibre. Alistamiento y seriales no requeridos.'}
                                </p>
                            </div>
                        </div>
                        ${isPendingFullCancel ? `
                        <button type="button" onclick="window.confirmFullOrderCancellation('${orderId}')" class="px-3.5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white font-black text-xs uppercase tracking-wider rounded-xl shadow transition flex items-center gap-1.5 active:scale-95 cursor-pointer shrink-0">
                            <i class="fa-solid fa-check"></i> Cancelar Full (0 Retorno Stock)
                        </button>` : ''}
                    </div>
                `;
            }

            let flexBannerHtml = '';
            if (isFlex) {
                flexBannerHtml = `
                    <div class="mb-4 p-4 rounded-2xl bg-sky-50 border border-sky-300 text-sky-950 shadow-sm flex items-center justify-between">
                        <div class="flex items-center gap-3">
                            <div class="w-10 h-10 rounded-xl bg-sky-600 text-white flex items-center justify-center text-lg font-black shrink-0">
                                <i class="fa-solid fa-bolt"></i>
                            </div>
                            <div>
                                <div class="flex items-center gap-2">
                                    <span class="bg-sky-600 text-white text-[9px] font-black px-2 py-0.5 rounded shadow-2xs uppercase tracking-wider inline-flex items-center gap-1"><i class="fa-solid fa-bolt text-[8px]"></i> FLEX</span>
                                    <span class="font-black text-xs uppercase text-sky-900 tracking-wider">Mercado Envíos Flex (Mismo Día)</span>
                                </div>
                                <p class="text-[11px] text-sky-800 font-medium mt-0.5">
                                    Despacho prioritario el mismo día con mensajería urbana (Despacho Bogotá).
                                </p>
                            </div>
                        </div>
                    </div>
                `;
            }

            paymentSection.innerHTML = `${cancelBannerHtml}${fullBannerHtml}${flexBannerHtml}<div class="flex justify-between items-start"><div class="flex items-center gap-3"><div class="w-10 h-10 rounded-xl bg-slate-50 flex items-center justify-center ${mInfo.color} text-lg"><i class="${mInfo.icon}"></i></div><div><p class="text-[10px] font-black uppercase text-gray-400 leading-none mb-1">Método de Pago</p><p class="text-xs font-black text-brand-black uppercase">${mInfo.label}</p></div></div>${statusHtml}</div>${o.paymentId ? `<div class="mt-2 pt-2 border-t border-gray-100 text-[9px] text-gray-400 font-mono">Ref: ${o.paymentId}</div>` : ''}${mlBreakdownHtml}`;
            paymentSection.classList.remove('hidden');
        }

        safeSetText('modal-client-name', o.userName || 'Cliente');
        safeSetText('modal-client-doc', o.clientDoc || '---');
        safeSetText('modal-client-contact', o.phone || o.userEmail || '');

        const addr = o.shippingData?.address || o.address || 'Retiro en Tienda / Local';
        const city = o.shippingData?.city || o.city || 'Bogotá';
        const dept = o.shippingData?.department || "";
        safeSetText('modal-delivery-address', addr);
        safeSetText('modal-delivery-city', `${city}${dept ? ', ' + dept : ''}`);

        const trackingContainer = getEl('modal-tracking-info');
        if (trackingContainer) {
            if (o.shippingCarrier && o.shippingTracking) {
                safeSetText('modal-carrier', o.shippingCarrier);
                safeSetText('modal-tracking-number', o.shippingTracking);
                trackingContainer.classList.remove('hidden');
            } else trackingContainer.classList.add('hidden');
        }

        // Rótulos de Envío MercadoLibre
        const mlLabelContainer = getEl('modal-ml-label-container');
        const printBtn = getEl('btn-print-ml-label');
        if (mlLabelContainer && printBtn) {
            const shipmentId = o.shippingId || o.shippingData?.shipmentId;
            if (isML && (shipmentId || orderId)) {
                let functionsUrl = "https://us-central1-pixeltechcol.cloudfunctions.net/getMercadoLibreLabel";
                if (window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1") {
                    functionsUrl = "http://localhost:5001/pixeltechcol/us-central1/getMercadoLibreLabel";
                }
                let store = String(o.mlStore || '');
                if (!store) {
                    if (o.source === 'MERCADOLIBRE_STORE2' || o.source === 'MERCADOLIBRE_2' || String(orderId).startsWith('ML2-')) store = '2';
                    else if (o.source === 'MERCADOLIBRE_STORE3' || o.source === 'MERCADOLIBRE_3' || String(orderId).startsWith('ML3-')) store = '3';
                    else store = '1';
                }
                const queryStr = shipmentId ? `shipmentId=${shipmentId}&store=${store}&orderId=${orderId}` : `orderId=${orderId}&store=${store}`;
                printBtn.href = `${functionsUrl}?${queryStr}`;
                printBtn.target = "_blank";
                mlLabelContainer.classList.remove('hidden');
            } else {
                mlLabelContainer.classList.add('hidden');
                printBtn.href = "#";
            }
        }

        const notesEl = getEl('modal-order-notes');
        if(notesEl) {
            if (o.notes || o.shippingData?.notes) { getEl('note-text').textContent = o.notes || o.shippingData.notes; notesEl.classList.remove('hidden'); } 
            else notesEl.classList.add('hidden'); 
        }

        const billingSec = getEl('modal-billing-section');
        if (billingSec) {
            const bill = o.billingInfo || o.billingData;
            if (o.requiresInvoice && bill) {
                billingSec.classList.remove('hidden');
                safeSetText('bill-modal-name', bill.name);
                safeSetText('bill-modal-id', bill.taxId);
                safeSetText('bill-modal-email', bill.email);
            } else billingSec.classList.add('hidden');
        }

        const isLocked = ['DESPACHADO', 'ENTREGADO', 'CANCELADO', 'RECHAZADO', 'DEVUELTO', 'DEVOLUCION_PARCIAL'].includes(o.status);
        const itemsList = getEl('modal-items-list-responsive');
        
        if (itemsList) {
            // Cargar borrador compartido en nube (con respaldo local si aplica)
            const draftData = (!isLocked) ? getDraftSerials(orderId, currentOrderData) : null;
            const draftSerials = draftData?.serials || null;
            const cloudDraftOnly = (!isLocked) ? extractCloudDraft(currentOrderData) : null;
            lastSyncedDraftSignature = buildDraftSignature(cloudDraftOnly?.serials || {});
            let restoredDraftCount = 0;

            if (isLocked) {
                clearDraftSerials(orderId, { syncCloud: Boolean(o.alistamientoDraft) });
            }

            const itemsHtml = (o.items || []).map((item, idx) => {
                const img = item.mainImage || item.image || '/img/placeholder-tech.webp';
                let snInputs = '';
                let itemAllNoSerial = true;
                const totalUnits = item.quantity || 1;

                for (let i = 0; i < totalUnits; i++) {
                    const serverVal = (item.sns && item.sns[i]) ? item.sns[i] : '';
                    const draftVal = draftSerials ? draftSerials[`${idx}_${i}`] : undefined;

                    let val = serverVal;
                    if (draftVal !== undefined && draftVal !== '') {
                        val = draftVal;
                        if (val !== serverVal) restoredDraftCount++;
                    }

                    const isValNoSerial = isNoSerial(val);
                    if (!isValNoSerial) itemAllNoSerial = false;
                    const isReturned = Array.isArray(item.returnedSns) && item.returnedSns.includes(val);
                    const lockClass = isLocked 
                        ? (isReturned 
                            ? 'bg-purple-50 text-purple-700 border-purple-200 cursor-not-allowed line-through font-semibold' 
                            : (isValNoSerial ? 'bg-amber-50 text-amber-800 border-amber-200 cursor-not-allowed' : 'bg-gray-100 text-gray-500 cursor-not-allowed border-gray-200')) 
                        : (isValNoSerial ? 'bg-amber-50 text-amber-800 border-amber-300' : 'bg-white text-brand-black border-gray-200 focus:border-brand-cyan focus:ring-1 focus:ring-brand-cyan/20');
                    const placeholder = isLocked ? (val || 'No registrado') : (isValNoSerial ? 'SIN-SERIAL' : 'Escanea Serial (o N/A)');
                    const badgeHtml = isReturned 
                        ? `<span class="absolute right-2.5 top-1/2 -translate-y-1/2 text-[8px] font-black uppercase tracking-wider px-2 py-0.5 rounded-md bg-purple-100 text-purple-700 border border-purple-200 flex items-center gap-1 shadow-2xs"><i class="fa-solid fa-rotate-left text-[7px]"></i> Devuelto</span>` 
                        : '';
                    snInputs += `<div class="relative mb-2">
                        <i class="fa-solid fa-barcode absolute left-3 top-3 text-brand-black text-xs"></i>
                        <input type="text" placeholder="${placeholder}" value="${val}" data-item-index="${idx}" data-unit-index="${i}" class="sn-input w-full rounded-xl py-2 pl-8 ${isReturned ? 'pr-24' : 'pr-3'} text-xs font-mono font-bold outline-none transition-all uppercase border ${lockClass}" ${isLocked ? 'readonly' : ''}>
                        ${badgeHtml}
                    </div>`;
                }

                const itemHasAllNoSerial = itemAllNoSerial && totalUnits > 0;

                const localProd = (editProductsCache || []).find(p => p.id === item.id) || null;
                const effectiveSku = item.sku || localProd?.sku || '';

                const isUnlinked = isExternalOrUnknownProduct(item.id) || !effectiveSku || item.isLinkedToCatalog === false;
                const isManuallyLinked = item.isLinkedToCatalog === true || Boolean(item.linkedAt && effectiveSku);

                let linkProductHtml = '';
                if (canLinkProduct) {
                    if (isUnlinked && !isManuallyLinked) {
                        linkProductHtml = `
                            <div class="mt-2 p-2.5 rounded-xl bg-amber-50 border border-amber-300 flex items-center justify-between flex-wrap gap-2 shadow-2xs">
                                <div class="flex items-center gap-1.5 text-amber-900 text-[10px] font-bold">
                                    <i class="fa-solid fa-triangle-exclamation text-amber-600"></i>
                                    <span>Sin SKU / No enlazado a catalogo local</span>
                                </div>
                                <button type="button" onclick="window.openLinkProductModal('${orderId}', ${idx})" class="px-2.5 py-1 bg-amber-600 hover:bg-amber-700 text-white font-black text-[9px] uppercase tracking-wider rounded-lg transition shadow-2xs flex items-center gap-1 cursor-pointer active:scale-95">
                                    <i class="fa-solid fa-link"></i> Enlazar a Producto Local
                                </button>
                            </div>
                        `;
                    } else {
                        linkProductHtml = `
                            <div class="mt-1 flex items-center gap-2 flex-wrap">
                                <span class="text-[9px] font-bold text-gray-500 font-mono">SKU: <span class="text-brand-black font-black">${effectiveSku || 'N/A'}</span></span>
                                ${isManuallyLinked ? `<span class="px-2 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 text-[8px] font-black uppercase flex items-center gap-1"><i class="fa-solid fa-circle-check text-emerald-600"></i> Enlazado a Catalogo</span>` : ''}
                                <button type="button" onclick="window.openLinkProductModal('${orderId}', ${idx})" class="text-[9px] font-bold text-brand-cyan hover:text-brand-black underline cursor-pointer ml-1">
                                    ${isManuallyLinked ? 'Cambiar enlace' : 'Vincular a catalogo'}
                                </button>
                            </div>
                        `;
                    }
                } else if (effectiveSku) {
                    linkProductHtml = `<div class="mt-1 text-[9px] font-bold text-gray-500 font-mono">SKU: <span class="text-brand-black font-black">${effectiveSku}</span></div>`;
                }

                return `
                    <div class="p-6 border-b border-gray-100 last:border-0 flex flex-col md:flex-row gap-6 items-start">
                        <div class="w-16 h-16 rounded-xl bg-white border border-gray-100 p-2 shrink-0 flex items-center justify-center shadow-xs">
                            <img src="${img}" class="max-w-full max-h-full object-contain">
                        </div>
                        <div class="flex-grow w-full">
                            <div class="flex justify-between mb-2">
                                <h5 class="font-black text-xs uppercase text-brand-black">${item.name || item.title}</h5>
                                <span class="text-xs font-black text-brand-cyan">x${item.quantity}</span>
                            </div>
                            <div class="flex gap-2 mb-2">
                                ${item.color ? `<span class="text-[8px] font-black uppercase bg-slate-100 px-2 py-1 rounded text-brand-black border border-gray-200">${item.color}</span>` : ''}
                                ${item.capacity ? `<span class="text-[8px] font-black uppercase bg-slate-100 px-2 py-1 rounded text-brand-black border border-gray-200">${item.capacity}</span>` : ''}
                            </div>
                            ${linkProductHtml ? `<div class="mb-3">${linkProductHtml}</div>` : ''}
                            <div class="bg-slate-100/60 p-3.5 rounded-2xl border border-gray-200/80">
                                <div class="flex items-center justify-between mb-2.5">
                                    <p class="text-[9px] font-black text-brand-black uppercase tracking-widest flex items-center gap-1.5">
                                        <i class="fa-solid fa-barcode text-brand-cyan"></i> Seriales (SN)
                                    </p>
                                    ${!isLocked ? `
                                        <button type="button" onclick="window.toggleItemNoSerial(${idx})" 
                                            id="btn-toggle-noserial-${idx}"
                                            class="text-[9px] font-bold text-gray-600 hover:text-brand-black bg-white hover:bg-slate-100 px-2.5 py-1 rounded-lg border border-gray-200 transition flex items-center gap-1 shadow-2xs">
                                            <i class="fa-solid fa-ban text-[8px] text-amber-500"></i>
                                            <span id="label-noserial-${idx}">${itemHasAllNoSerial ? 'Quitar Sin Serial' : 'Marcar Sin Serial (N/A)'}</span>
                                        </button>
                                    ` : ''}
                                </div>
                                <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">${snInputs}</div>
                            </div>
                        </div>
                    </div>`;
            }).join('');

            let draftBannerHtml = '';
            const authorSuffix = draftData?.updatedByName ? ` • por ${draftData.updatedByName}` : '';
            if (restoredDraftCount > 0 && !isLocked) {
                draftBannerHtml = `
                    <div id="draft-serials-banner" class="px-5 py-2.5 bg-cyan-500/10 border-b border-cyan-500/20 flex items-center justify-between flex-wrap gap-2 animate-fadeIn">
                        <div class="flex items-center gap-2">
                            <span class="w-2 h-2 rounded-full bg-cyan-500 animate-pulse"></span>
                            <span id="draft-banner-text" class="text-[10px] font-black uppercase text-cyan-950 tracking-wider flex items-center gap-1.5">
                                <i class="fa-solid fa-cloud-arrow-up text-brand-cyan"></i> Borrador compartido restaurado
                            </span>
                            <span id="draft-banner-count" class="text-[9px] font-bold text-cyan-700">(${restoredDraftCount} serial${restoredDraftCount > 1 ? 'es' : ''}${authorSuffix})</span>
                        </div>
                        <div class="flex items-center gap-2">
                            <span id="draft-banner-sync" class="text-[8px] font-bold text-cyan-700 uppercase tracking-wider hidden sm:inline"><i class="fa-solid fa-cloud-check text-emerald-600"></i> Visible en todos los equipos</span>
                            <button type="button" onclick="window.discardDraftSerials('${orderId}')" class="text-[9px] font-black uppercase text-rose-600 hover:text-white hover:bg-rose-500 bg-white px-2.5 py-1 rounded-lg border border-rose-200 transition shadow-2xs cursor-pointer active:scale-95" title="Descartar borrador compartido en todos los equipos">
                                <i class="fa-solid fa-trash-can mr-1"></i> Descartar
                            </button>
                        </div>
                    </div>
                `;
            } else if (!isLocked) {
                draftBannerHtml = `
                    <div id="draft-serials-banner" class="px-5 py-2.5 bg-cyan-500/10 border-b border-cyan-500/20 flex items-center justify-between flex-wrap gap-2 text-[9px] text-gray-500 font-bold hidden animate-fadeIn">
                        <div class="flex items-center gap-2">
                            <i class="fa-solid fa-cloud-arrow-up text-brand-cyan"></i>
                            <span id="draft-banner-text" class="text-cyan-950 uppercase font-black tracking-wider">Borrador compartido sincronizado</span>
                            <span id="draft-banner-count" class="text-cyan-700 font-bold"></span>
                        </div>
                        <div class="flex items-center gap-2">
                            <span id="draft-banner-sync" class="text-[8px] font-bold text-cyan-700 uppercase tracking-wider hidden sm:inline"><i class="fa-solid fa-cloud-check text-emerald-600"></i> Visible en todos los equipos</span>
                            <button type="button" onclick="window.discardDraftSerials('${orderId}')" class="text-[9px] font-black uppercase text-rose-600 hover:text-white hover:bg-rose-500 bg-white px-2.5 py-1 rounded-lg border border-rose-200 transition shadow-2xs cursor-pointer active:scale-95" title="Limpiar borrador compartido en todos los equipos">
                                <i class="fa-solid fa-trash-can mr-1"></i> Descartar
                            </button>
                        </div>
                    </div>
                `;
            }

            itemsList.innerHTML = draftBannerHtml + itemsHtml;

            if (!isLocked) {
                // Si existia un borrador legacy solo local (sin copia en nube aun), subirlo de inmediato a la nube
                if (draftData && draftData.source === 'local' && restoredDraftCount > 0) {
                    setTimeout(() => {
                        if (currentOrderId === orderId) saveDraftSerials(orderId, { syncCloud: true, forceCloud: true });
                    }, 150);
                }

                // Escuchar en tiempo real si otro equipo agrega o actualiza seriales del borrador de esta misma orden
                attachActiveOrderDraftListener(orderId);

                setTimeout(() => {
                    const allInputs = Array.from(document.querySelectorAll('.sn-input'));
                    const updateInputStyle = (el, val) => {
                        const noSn = isNoSerial(val);
                        if (noSn) {
                            el.classList.add('bg-amber-50', 'text-amber-800', 'border-amber-300');
                            el.classList.remove('bg-white', 'text-brand-black', 'border-gray-200');
                        } else {
                            el.classList.remove('bg-amber-50', 'text-amber-800', 'border-amber-300');
                            el.classList.add('bg-white', 'text-brand-black', 'border-gray-200');
                        }
                    };

                    allInputs.forEach((input, currentIndex) => {
                        updateInputStyle(input, input.value.trim().toUpperCase());

                        let debounceTimer = null;
                        // Mientras escribe dentro de la misma casilla: solo actualiza estilo y respaldo local (sin saturar Firestore)
                        input.addEventListener('input', function() {
                            clearTimeout(debounceTimer);
                            debounceTimer = setTimeout(() => {
                                updateInputStyle(this, this.value.trim().toUpperCase());
                                saveDraftSerials(currentOrderId, { syncCloud: false });
                            }, 150);
                        });

                        // Al confirmar o cambiar de casilla: normaliza, valida duplicados y guarda automaticamente en la nube
                        input.addEventListener('change', function() {
                            clearTimeout(debounceTimer);
                            let val = this.value.trim().toUpperCase().replace(/[\/\\;\s]+$/, '');
                            this.value = val;
                            if (!val) {
                                updateInputStyle(this, '');
                                saveDraftSerials(currentOrderId, { syncCloud: true });
                                return; 
                            }
                            if (isNoSerial(val)) {
                                this.value = 'SIN-SERIAL';
                                updateInputStyle(this, 'SIN-SERIAL');
                                saveDraftSerials(currentOrderId, { syncCloud: true });
                                return;
                            }
                            updateInputStyle(this, val);

                            const isDuplicate = allInputs.some(otherInput => otherInput !== this && !isNoSerial(otherInput.value) && otherInput.value.trim().toUpperCase() === val);
                            if (isDuplicate) {
                                showActionToast(`El serial "${val}" ya fue escaneado en esta orden. Por favor revisa.`, 'error');
                                this.value = ""; 
                                this.focus(); 
                                this.classList.add('border-red-500', 'bg-red-50');
                                setTimeout(() => this.classList.remove('border-red-500', 'bg-red-50'), 2000);
                            }
                            saveDraftSerials(currentOrderId, { syncCloud: true });
                        });

                        // Al salir de la casilla (Tab, clic en otra casilla o fuera): guarda automatico en la nube
                        input.addEventListener('blur', function() {
                            clearTimeout(debounceTimer);
                            let val = this.value.trim().toUpperCase().replace(/[\/\\;\s]+$/, '');
                            if (isNoSerial(val)) val = 'SIN-SERIAL';
                            if (this.value !== val) this.value = val;
                            updateInputStyle(this, val);
                            saveDraftSerials(currentOrderId, { syncCloud: true });
                        });

                        input.addEventListener('keydown', function(e) {
                            if (e.key === 'Enter') {
                                e.preventDefault(); 
                                this.dispatchEvent(new Event('change'));
                                if (this.value.trim() !== "") {
                                    const nextInput = allInputs[currentIndex + 1];
                                    if (nextInput) {
                                        nextInput.focus();
                                        nextInput.select();
                                    } else { 
                                        const btnSave = getEl('btn-save-alistado'); 
                                        if(btnSave && !btnSave.classList.contains('hidden')) btnSave.focus(); 
                                    }
                                }
                            }
                        });
                    });
                }, 100); 
            }
        }

        // LÓGICA DE VISUALIZACIÓN DE TOTALES CON 4X1000
        const subtotal = o.subtotal || o.total;
        const shipping = o.shippingCost || 0;
        const tax4x1000 = o.tax4x1000 || 0; // Sacamos el 4x1000 de Firebase
        const totalOriginal = o.total || 0;
        const refunded = o.refundedAmount || 0;
        const netTotal = totalOriginal - refunded;

        safeSetText('modal-order-subtotal', `$${subtotal.toLocaleString('es-CO')}`);
        
        const isFleteAlCobro = o.shippingType === 'FLETE_AL_COBRO' || o.shippingData?.shippingType === 'FLETE_AL_COBRO';
        const shippingEl = getEl('modal-order-shipping');
        if (shippingEl) {
            if (isFleteAlCobro) {
                shippingEl.innerHTML = `<span class="bg-amber-100 text-amber-800 text-[10px] font-black uppercase px-2.5 py-1 rounded-md border border-amber-200"><i class="fa-solid fa-hand-holding-dollar mr-1"></i> Flete al Cobro</span>`;
            } else {
                shippingEl.textContent = shipping === 0 ? "GRATIS" : `$${shipping.toLocaleString('es-CO')}`;
            }
        }
        
        const totalContainer = getEl('modal-total-container');
        if (totalContainer) {
            let taxHtml = tax4x1000 > 0 ? `<p class="text-[9px] font-black text-purple-600 uppercase tracking-widest mb-0.5">4x1000: +$${tax4x1000.toLocaleString('es-CO')}</p>` : '';
            
            if (refunded > 0) {
                totalContainer.innerHTML = `<div class="flex flex-col items-start"><p class="text-[9px] font-black text-gray-400 uppercase tracking-widest mb-0.5">Total Original</p><p class="text-xs font-bold text-gray-400 line-through decoration-red-300">$${totalOriginal.toLocaleString('es-CO')}</p>${taxHtml}<p class="text-[9px] font-black text-red-500 uppercase tracking-widest mt-1 mb-0.5">Devolución</p><p class="text-xs font-bold text-red-500">-$${refunded.toLocaleString('es-CO')}</p><div class="w-full h-px bg-gray-200 my-1.5"></div><p class="text-[9px] font-black text-brand-black uppercase tracking-widest mb-0.5">Total Neto</p><h4 class="text-2xl md:text-3xl font-black text-brand-black leading-none">$${netTotal.toLocaleString('es-CO')}</h4></div>`;
            } else {
                totalContainer.innerHTML = `<div class="flex flex-col items-start">${taxHtml}<p class="text-[9px] font-black text-brand-black uppercase tracking-widest mb-0.5">Total Neto</p><h4 id="modal-order-total" class="text-2xl md:text-3xl font-black text-brand-black leading-none">$${totalOriginal.toLocaleString('es-CO')}</h4></div>`;
            }
        }

        const footerActions = getEl('modal-footer-actions');
        const footerMsg = getEl('modal-footer-msg');
        
        ['btn-refund-action', 'btn-cancel-action', 'btn-edit-action'].forEach(id => {
            const btn = document.getElementById(id); if(btn) btn.remove();
        });

        if (footerActions) {
            footerActions.classList.add('hidden');
            footerActions.classList.remove('flex-col');
            footerActions.classList.add('flex-row', 'flex-wrap', 'justify-end', 'items-center', 'gap-2.5');
        }
        if (footerMsg) footerMsg.classList.add('hidden');
        
        const btnAlistar = getEl('btn-save-alistado');
        const btnDespachar = getEl('btn-set-despachado');
        if(btnAlistar) {
            btnAlistar.className = "w-11 h-11 bg-brand-black text-white hover:bg-slate-800 rounded-xl transition-all flex items-center justify-center shadow-sm shrink-0 hidden";
            btnAlistar.title = "Guardar Alistamiento";
            btnAlistar.innerHTML = '<i class="fa-solid fa-floppy-disk text-base"></i>';
            btnAlistar.classList.add('hidden');
        }
        if(btnDespachar) {
            btnDespachar.className = "h-11 px-4 sm:px-5 bg-emerald-500 text-white hover:bg-emerald-600 rounded-xl font-black uppercase text-[10px] tracking-wider transition-all flex items-center justify-center gap-2 shadow-sm shrink-0 hidden";
            btnDespachar.innerHTML = '<i class="fa-solid fa-truck-fast mr-1.5"></i> Marcar Despachado';
            btnDespachar.classList.add('hidden');
        }

        const isFinished = ['CANCELADO', 'RECHAZADO', 'DEVUELTO'].includes(o.status);

        if (isFull) {
            if (footerMsg) { 
                footerMsg.innerHTML = '<span class="text-emerald-700 font-bold flex items-center gap-2"><i class="fa-solid fa-circle-check"></i> Alistamiento y despacho gestionado por MercadoLibre Full</span>'; 
                footerMsg.classList.remove('hidden'); 
            }
            if (btnAlistar) btnAlistar.classList.add('hidden');
            if (btnDespachar) btnDespachar.classList.add('hidden');
        } else if (o.status === 'PENDIENTE_PAGO') {
            if (footerMsg) { footerMsg.innerHTML = '<span class="text-orange-500 font-bold flex items-center gap-2"><i class="fa-solid fa-clock"></i> Esperando pago...</span>'; footerMsg.classList.remove('hidden'); }
        } else if (isLocked && !['DESPACHADO', 'ENTREGADO', 'DEVOLUCION_PARCIAL'].includes(o.status)) {
            if (footerMsg) { footerMsg.innerHTML = `<span class="text-red-500 font-bold flex items-center gap-2"><i class="fa-solid fa-ban"></i> Pedido ${o.status}</span>`; footerMsg.classList.remove('hidden'); }
        } else if (o.status === 'ALISTADO') {
            if (footerActions) footerActions.classList.remove('hidden');
            if (btnAlistar) {
                btnAlistar.classList.remove('hidden');
                btnAlistar.title = "Actualizar Alistamiento";
                btnAlistar.innerHTML = '<i class="fa-solid fa-floppy-disk text-base"></i>';
            }
            if (btnDespachar) btnDespachar.classList.remove('hidden');
        } else if (['DESPACHADO', 'ENTREGADO', 'DEVOLUCION_PARCIAL'].includes(o.status)) { 
             if (btnAlistar) btnAlistar.classList.add('hidden');
             if (btnDespachar) btnDespachar.classList.add('hidden');
             if (footerActions) {
                 footerActions.classList.remove('hidden');
                 const btnRefund = document.createElement('button');
                 btnRefund.id = 'btn-refund-action';
                 btnRefund.className = "h-11 px-4 bg-white text-red-500 border border-red-200 hover:bg-red-50 rounded-xl font-black uppercase text-[10px] tracking-wider transition-all flex items-center justify-center gap-2 shadow-sm shrink-0";
                 btnRefund.innerHTML = `<i class="fa-solid fa-rotate-left text-xs"></i> <span>Devolución</span>`;
                 btnRefund.onclick = () => openRefundModal(currentOrderData);
                 footerActions.prepend(btnRefund);
             }
        } else {
            if (footerActions) footerActions.classList.remove('hidden');
            if (btnAlistar) {
                btnAlistar.classList.remove('hidden');
                btnAlistar.title = "Guardar Alistamiento";
                btnAlistar.innerHTML = '<i class="fa-solid fa-floppy-disk text-base"></i>';
            }
        }

        if (isAdmin && !isFinished) {
            if (footerActions) {
                footerActions.classList.remove('hidden');

                // Permitir editar órdenes en estados previos a despacho (PENDIENTE de cualquier origen, EN_PREPARACION y ALISTADO)
                if (['PENDIENTE', 'EN_PREPARACION', 'ALISTADO'].includes(o.status)) {
                    const btnEdit = document.createElement('button');
                    btnEdit.id = 'btn-edit-action';
                    btnEdit.className = "w-11 h-11 bg-cyan-50 text-brand-black border border-brand-cyan/40 hover:bg-brand-cyan rounded-xl transition-all flex items-center justify-center shadow-2xs shrink-0";
                    btnEdit.innerHTML = `<i class="fa-solid fa-pen-to-square text-base"></i>`;
                    btnEdit.title = "Editar Orden";
                    btnEdit.onclick = () => openEditOrderModal(currentOrderData);
                    footerActions.prepend(btnEdit);
                }

                const btnCancel = document.createElement('button');
                btnCancel.id = 'btn-cancel-action';
                btnCancel.className = "w-11 h-11 bg-red-50 text-red-600 border border-red-200/80 hover:bg-red-500 hover:text-white rounded-xl transition-all flex items-center justify-center shadow-2xs shrink-0";
                btnCancel.innerHTML = `<i class="fa-solid fa-ban text-base"></i>`;
                btnCancel.title = "Anular Venta";
                btnCancel.onclick = () => cancelManualOrder(currentOrderData);
                footerActions.prepend(btnCancel);
            }
        }

        modal.classList.remove('hidden');

    } catch (e) { console.error(e); }
}

// ==========================================================================
// MODAL DE ANULACIÓN DE ORDEN MANUAL/ONLINE (ADMIN)
// ==========================================================================
let pendingCancelOrder = null;

function injectCancelOrderModalHtml() {
    if (getEl('cancel-order-modal')) return;
    const html = `
    <div id="cancel-order-modal" class="fixed inset-0 z-[110] hidden flex items-center justify-center p-4 bg-slate-900/80 backdrop-blur-xs">
        <div class="relative bg-white w-full max-w-lg rounded-[2rem] shadow-2xl flex flex-col overflow-hidden animate-fadeIn">
            <!-- Header -->
            <div class="px-6 py-5 bg-rose-50 border-b border-rose-100 flex items-center justify-between">
                <div class="flex items-center gap-2.5 text-rose-700">
                    <div class="w-9 h-9 rounded-xl bg-rose-100 flex items-center justify-center text-rose-600 font-black shrink-0">
                        <i class="fa-solid fa-ban text-sm"></i>
                    </div>
                    <div>
                        <h3 class="text-base font-black uppercase tracking-tight text-brand-black">Anular Venta / Pedido</h3>
                        <p class="text-[10px] font-bold text-gray-500 uppercase" id="com-order-title">Orden #...</p>
                    </div>
                </div>
                <button type="button" onclick="window.closeCancelOrderModal()" class="w-8 h-8 rounded-full bg-white text-gray-400 hover:text-gray-700 border border-gray-200 flex items-center justify-center transition cursor-pointer">
                    <i class="fa-solid fa-xmark text-sm"></i>
                </button>
            </div>
            
            <!-- Body -->
            <div class="p-6 space-y-4 text-xs">
                <div class="p-4 bg-rose-50/60 rounded-xl border border-rose-100/80 text-rose-900">
                    <p class="font-bold text-xs mb-1">¿Estás seguro de anular esta venta?</p>
                    <ul class="list-disc list-inside text-[11px] space-y-1 text-rose-800 font-medium">
                        <li>La orden cambiará permanentemente a estado <strong>CANCELADO</strong>.</li>
                        <li>Si hubo dinero recibido en caja o cuentas, se reversará automáticamente en tesorería.</li>
                    </ul>
                </div>

                <!-- Resumen de productos -->
                <div>
                    <span class="text-[9px] font-black uppercase text-gray-400 tracking-wider block mb-1.5">Productos en la orden</span>
                    <div id="com-items-summary" class="bg-slate-50 border border-gray-100 rounded-xl p-3 max-h-36 overflow-y-auto custom-scroll space-y-1 text-[11px]">
                    </div>
                </div>

                <!-- Checkbox Gestión de Stock -->
                <div class="bg-gray-50 border border-gray-200 rounded-xl p-3.5">
                    <label class="flex items-start gap-3 cursor-pointer select-none">
                        <input type="checkbox" id="com-return-stock-checkbox" checked class="mt-0.5 w-4 h-4 text-emerald-600 border-gray-300 rounded focus:ring-emerald-500 cursor-pointer">
                        <div>
                            <div class="flex items-center gap-2">
                                <span class="font-black text-xs text-brand-black">Devolver unidades al inventario de bodega</span>
                                <span class="px-1.5 py-0.5 rounded text-[9px] font-black uppercase bg-emerald-100 text-emerald-700">Recomendado</span>
                            </div>
                            <p class="text-[10px] text-gray-500 mt-0.5 leading-snug">
                                Reintegra automáticamente las cantidades al stock del catálogo. Desmarca únicamente si esta orden es histórica previa a la toma física de inventario.
                            </p>
                        </div>
                    </label>
                </div>
            </div>

            <!-- Footer -->
            <div class="px-6 py-4 bg-gray-50 border-t border-gray-100 flex items-center justify-end gap-2.5">
                <button type="button" onclick="window.closeCancelOrderModal()" class="h-10 px-4 rounded-xl bg-white border border-gray-200 hover:bg-gray-100 text-gray-700 font-black text-xs uppercase tracking-wider transition cursor-pointer">
                    No anular
                </button>
                <button type="button" id="com-btn-confirm" onclick="window.executeCancelManualOrder()" class="h-10 px-5 rounded-xl bg-rose-600 hover:bg-rose-700 text-white font-black text-xs uppercase tracking-wider shadow transition flex items-center gap-2 cursor-pointer active:scale-95">
                    <i class="fa-solid fa-ban"></i>
                    <span>Confirmar Anulación</span>
                </button>
            </div>
        </div>
    </div>`;
    document.body.insertAdjacentHTML('beforeend', html);
}

export function openCancelOrderModal(order) {
    if (!order) return;
    pendingCancelOrder = order;
    injectCancelOrderModalHtml();

    const ordNum = order.internalOrderNumber || (order.id ? order.id.slice(0, 8) : '---');
    const clientName = order.userName || order.clientName || order.buyerInfo?.name || 'Cliente';
    const titleEl = getEl('com-order-title');
    if (titleEl) titleEl.textContent = `Orden #${ordNum} - ${clientName}`;

    const itemsContainer = getEl('com-items-summary');
    if (itemsContainer) {
        if (order.items && order.items.length > 0) {
            itemsContainer.innerHTML = order.items.map(it => {
                const varLabel = [it.color, it.capacity].filter(Boolean).join(' / ');
                return `<div class="flex justify-between items-center py-1 border-b border-gray-200/50 last:border-0">
                    <span class="font-bold text-gray-800">${it.name || 'Producto'} ${varLabel ? `<span class="text-gray-500 font-normal">(${varLabel})</span>` : ''}</span>
                    <span class="font-black text-brand-black px-2 py-0.5 bg-white border border-gray-200 rounded text-[10px]">x${it.quantity || 1}</span>
                </div>`;
            }).join('');
        } else {
            itemsContainer.innerHTML = '<p class="text-gray-400 italic">Esta orden no tiene productos listados.</p>';
        }
    }

    // Por defecto SIEMPRE marcado devolver stock
    const chk = getEl('com-return-stock-checkbox');
    if (chk) chk.checked = true;

    const btn = getEl('com-btn-confirm');
    if (btn) {
        btn.disabled = false;
        btn.innerHTML = '<i class="fa-solid fa-ban"></i> <span>Confirmar Anulación</span>';
    }

    const modal = getEl('cancel-order-modal');
    if (modal) modal.classList.remove('hidden');
}

export function closeCancelOrderModal() {
    const modal = getEl('cancel-order-modal');
    if (modal) modal.classList.add('hidden');
    pendingCancelOrder = null;
}

window.openCancelOrderModal = openCancelOrderModal;
window.closeCancelOrderModal = closeCancelOrderModal;

const inFlightCancelOrders = new Set();

function notifyOrderPatchedLocally(orderId, partialUpdates = {}) {
    if (!orderId) return;
    try {
        if (window.SmartAdminOrdersSync && typeof window.SmartAdminOrdersSync.patchOrderLocally === 'function') {
            window.SmartAdminOrdersSync.patchOrderLocally(orderId, partialUpdates);
        } else {
            if (typeof window.reCalcularFiltroLocal === 'function') window.reCalcularFiltroLocal();
            if (typeof window.renderOrdersFromMemory === 'function') window.renderOrdersFromMemory();
        }
        if (typeof window.patchDashboardOrderLocally === 'function') {
            window.patchDashboardOrderLocally(orderId, partialUpdates);
        }
    } catch (syncErr) {
        console.warn("[OrderActions] Error refrescando cache local:", syncErr);
    }
}

window.executeCancelManualOrder = async function() {
    const order = pendingCancelOrder || currentOrderData;
    if (!order || !order.id) return;
    if (inFlightCancelOrders.has(order.id)) return;
    inFlightCancelOrders.add(order.id);

    const btn = getEl('com-btn-confirm');
    if (btn) {
        btn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin"></i> <span>Procesando...</span>';
        btn.disabled = true;
    }

    const shouldReturnStock = Boolean(getEl('com-return-stock-checkbox')?.checked);
    const userName = auth.currentUser?.displayName || auth.currentUser?.email || 'Administrador';

    try {
        let isStockDeducted = false;
        let freshItems = [];
        let isFullOrder = false;
        let ordNum = order.internalOrderNumber || order.id;
        let finalPaymentStatus = 'CANCELLED';
        let clearedStaleFlagOnly = false;

        await runTransaction(db, async (t) => {
            isStockDeducted = false;
            freshItems = [];
            clearedStaleFlagOnly = false;

            const oRef = doc(db, "orders", order.id);
            const oSnap = await t.get(oRef);
            if (!oSnap.exists()) throw new Error("La orden no existe.");
            const oData = oSnap.data();

            if (oData.status === 'CANCELADO') {
                if (oData.cancellationPendingConfirm === true || !oData.cancellationConfirmed) {
                    clearedStaleFlagOnly = true;
                    finalPaymentStatus = oData.paymentStatus || 'REFUNDED';
                    t.update(oRef, {
                        cancellationPendingConfirm: false,
                        cancellationConfirmed: true,
                        cancellationConfirmedBy: oData.cancellationConfirmedBy || userName,
                        cancellationConfirmedAt: oData.cancellationConfirmedAt || serverTimestamp(),
                        updatedAt: serverTimestamp()
                    });
                    return;
                }
                throw new Error("La orden ya estaba cancelada.");
            }

            isStockDeducted = oData.isStockDeducted === true || (oData.source === 'MANUAL' && oData.isStockDeducted !== false);
            freshItems = Array.isArray(oData.items) ? oData.items : [];
            isFullOrder = Boolean(oData.isFull || oData.isMlFull || oData.logisticType === 'fulfillment');
            ordNum = oData.internalOrderNumber || order.id;

            let accSnap = null;
            let accRef = null;
            if (oData.amountPaid > 0 && oData.paymentAccountId && oData.paymentStatus !== 'REFUNDED') {
                accRef = doc(db, "accounts", oData.paymentAccountId);
                accSnap = await t.get(accRef);
            }

            const remRef = doc(db, "remissions", order.id);
            const remSnap = await t.get(remRef);

            if (accSnap && accSnap.exists()) {
                const newBalance = (Number(accSnap.data().balance) || 0) - (Number(oData.amountPaid) || 0);
                t.update(accRef, { balance: newBalance });

                const expenseRef = doc(collection(db, "expenses"));
                t.set(expenseRef, {
                    amount: oData.amountPaid,
                    category: "Anulación de Venta",
                    description: `Reverso por anulación de Orden #${order.id.slice(0,8)}`,
                    paymentMethod: accSnap.data().name,
                    supplierName: oData.userName || "Cliente",
                    date: serverTimestamp(),
                    createdAt: serverTimestamp(),
                    type: 'EXPENSE',
                    orderId: order.id,
                    isRefund: true
                });
            }

            finalPaymentStatus = oData.amountPaid > 0 ? 'REFUNDED' : 'CANCELLED';
            const updateObj = {
                status: 'CANCELADO',
                isStockDeducted: false,
                cancellationPendingConfirm: false,
                cancellationConfirmed: true,
                cancellationConfirmedBy: userName,
                cancellationConfirmedAt: serverTimestamp(),
                cancelledWithoutStockReturn: !shouldReturnStock,
                paymentStatus: finalPaymentStatus,
                refundedAmount: (oData.refundedAmount || 0) + (oData.amountPaid || 0),
                alistamientoDraft: null,
                cancelReason: shouldReturnStock 
                    ? 'Anulada por Administrador (Con retorno de stock)' 
                    : 'Anulada por Administrador sin retorno de stock (Pre-Inventario Físico)',
                updatedAt: serverTimestamp()
            };
            if (oData.requiresInvoice) {
                updateObj.billingStatus = 'CANCELLED';
            }
            t.update(oRef, updateObj);

            if (remSnap.exists()) {
                t.update(remRef, { status: 'CANCELADO', updatedAt: serverTimestamp() });
            }
        });

        const stockWarnings = [];
        if (!clearedStaleFlagOnly && shouldReturnStock && isStockDeducted && freshItems.length > 0) {
            for (const item of freshItems) {
                if (item.stockDeducted === false) continue;
                const qtyToRestore = Math.max(0, (Number(item.quantity) || 1) - (Number(item.returnedQty) || 0));
                if (qtyToRestore <= 0) continue;
                const targetBranch = item.linkedBranch || (isFullOrder ? 'full' : 'bodega');
                try {
                    await safeAdjustStock(item.id, qtyToRestore, item.color, item.capacity, 'DEVOLUCION_CANCELACION', `Devolución por anulación del pedido #${ordNum}`, targetBranch);
                } catch (stkErr) {
                    console.error(`[Anulacion] Error restaurando stock de ${item.id}:`, stkErr);
                    stockWarnings.push(`${item.name || item.id}: ${stkErr?.message || stkErr}`);
                }
            }
        }

        // Liberar seriales legítimos a AVAILABLE o eliminar seriales regularizados
        try {
            const linkedSerials = await getDocs(query(collection(db, "product_serials"), where("orderId", "==", order.id)));
            if (!linkedSerials.empty) {
                const batchSerials = writeBatch(db);
                linkedSerials.forEach(d => {
                    const data = d.data();
                    if (isRegularizedSerial(data)) {
                        batchSerials.delete(d.ref);
                    } else {
                        batchSerials.update(d.ref, {
                            status: 'AVAILABLE',
                            orderId: null,
                            orderInternalNumber: null,
                            clientName: null,
                            clientPhone: null,
                            dispatchedAt: null,
                            returnedAt: serverTimestamp(),
                            updatedAt: serverTimestamp()
                        });
                    }
                });
                await batchSerials.commit();
            }
        } catch(errSerials) {
            console.warn("Error procesando seriales en anulación:", errSerials);
        }

        clearDraftSerials(order.id);
        notifyOrderPatchedLocally(order.id, {
            status: 'CANCELADO',
            cancellationPendingConfirm: false,
            cancellationConfirmed: true,
            isStockDeducted: false,
            paymentStatus: finalPaymentStatus
        });
        closeCancelOrderModal();

        let doneMsg = "Venta anulada exitosamente.\n" + (shouldReturnStock ? "El stock fue devuelto al catálogo" : "Stock no modificado") + " y el dinero fue revertido de la cuenta (si aplica).";
        if (stockWarnings.length > 0) {
            doneMsg += "\n\nAdvertencia en stock (revisar manualmente):\n- " + stockWarnings.join("\n- ");
        }
        alert(doneMsg);
        getEl('order-modal')?.classList.add('hidden');
        currentOrderData = null;

    } catch (error) {
        console.error(error);
        if (String(error?.message || '').includes('ya estaba cancelada')) {
            notifyOrderPatchedLocally(order.id, { status: 'CANCELADO', cancellationPendingConfirm: false, cancellationConfirmed: true });
            closeCancelOrderModal();
            getEl('order-modal')?.classList.add('hidden');
        }
        alert("Error al anular: " + (error.message || error));
    } finally {
        inFlightCancelOrders.delete(order.id);
        if (btn) {
            btn.innerHTML = '<i class="fa-solid fa-ban"></i> <span>Confirmar Anulación</span>';
            btn.disabled = false;
        }
    }
};

async function cancelManualOrder(order) {
    openCancelOrderModal(order);
}
window.cancelManualOrder = cancelManualOrder;

// ==========================================================================
// NUEVO: EDITAR ORDEN MANUAL (ADMIN) + 4x1000
// ==========================================================================
let editOrderOriginal = null;
let editItems = [];

// Precargar catálogo de productos para el buscador de edición
if (typeof AdminStore !== 'undefined' && AdminStore.subscribeToProducts) {
    try {
        AdminStore.subscribeToProducts(p => {
            editProductsCache = p || [];
            isProductsSubscribed = true;
        });
    } catch(err) {
        console.warn("[OrderActions] No se pudo autosuscribir a productos:", err);
    }
}

function isExternalOrUnknownProduct(id) {
    if (!id || typeof id !== 'string') return true;
    return id.startsWith('ML-UNKNOWN') || id.startsWith('UNKNOWN-');
}

async function safeAdjustStock(id, delta, color, capacity, reason = null, details = null, targetBranch = 'bodega', retries = 3) {
    if (!id || isExternalOrUnknownProduct(id)) {
        console.warn(`[Stock] Omitiendo ajuste para producto externo o sin ID local: ${id}`);
        return;
    }
    const branch = (typeof targetBranch === 'string' && targetBranch) ? targetBranch : 'bodega';
    for (let i = 0; i < retries; i++) {
        try {
            await adjustStock(id, delta, color, capacity, reason, details, branch);
            return; 
        } catch(e) {
            const errStr = String(e?.message || e || '');
            if (errStr.includes("no existe") || errStr.includes("not exist")) {
                console.warn(`[Stock] Producto ${id} no encontrado en catálogo local. Omitiendo ajuste de stock.`);
                return;
            }
            if (i === retries - 1) throw e;
            console.warn(`[Stock] Reintento por choque con Centinela para ${id}...`);
            await new Promise(r => setTimeout(r, 800)); 
        }
    }
}

// ==========================================================================
// CANCELACIONES DE MERCADOLIBRE (RETENCIÓN EN BODEGA Y LIBERACIÓN DE SERIALES)
// ==========================================================================
export async function confirmOrderCancellation(orderId) {
    if (!orderId) return;
    if (inFlightCancelOrders.has(orderId)) return;
    inFlightCancelOrders.add(orderId);

    try {
        const oSnap = await getDoc(doc(db, "orders", orderId));
        if (!oSnap.exists()) {
            alert("No se encontró el pedido en la base de datos.");
            return;
        }

        const o = oSnap.data();
        if (o.status === 'CANCELADO' && o.cancellationConfirmed && !o.cancellationPendingConfirm) {
            notifyOrderPatchedLocally(orderId, {
                status: 'CANCELADO',
                cancellationPendingConfirm: false,
                cancellationConfirmed: true,
                isStockDeducted: false
            });
            showActionToast("Esta cancelación ya estaba confirmada. Se actualizó la vista.", "info");
            return;
        }

        const isFullOrder = Boolean(o.isFull || o.isMlFull || o.logisticType === 'fulfillment');

        // Si es orden FULL, delegar al flujo seguro de Full sin solicitar retención de bodega ni alterar inventario local
        if (isFullOrder) {
            inFlightCancelOrders.delete(orderId);
            return await confirmFullOrderCancellation(orderId);
        }

        const confirmMsg = 
            "Confirmar Retención de Pedido Cancelado:\n\n" +
            "¿Confirmas que este pedido NO fue despachado ni entregado a la transportadora y fue retenido en bodega?\n\n" +
            "Al confirmar:\n" +
            "• La orden pasará a estado CANCELADO.\n" +
            "• Los seriales asignados volverán a quedar disponibles en inventario para otra venta.\n" +
            "• La información de seriales y productos se conservará en el pedido para auditoría.\n" +
            "• El stock volverá a quedar cuadrado en bodega.\n\n" +
            "¿Deseas continuar?";

        if (!confirm(confirmMsg)) return;

        const userName = auth.currentUser?.displayName || auth.currentUser?.email || 'Usuario';

        // 1. Transaccion atomica PRIMERO para bloquear doble clic / doble retorno de stock y reversar tesoreria
        let itemsToRestore = [];
        let ordNum = orderId;
        await runTransaction(db, async (t) => {
            itemsToRestore = [];
            const oRef = doc(db, "orders", orderId);
            const freshSnap = await t.get(oRef);
            if (!freshSnap.exists()) throw new Error("El pedido no existe en la base de datos.");
            const freshOrder = freshSnap.data();

            if (freshOrder.status === 'CANCELADO' && freshOrder.cancellationConfirmed && !freshOrder.cancellationPendingConfirm) {
                throw new Error("Esta cancelación ya fue confirmada previamente.");
            }
            if (freshOrder.isFull || freshOrder.isMlFull || freshOrder.logisticType === 'fulfillment') {
                throw new Error("Este pedido es Mercado Envíos FULL y no debe retornar stock a bodega.");
            }

            ordNum = freshOrder.internalOrderNumber || orderId;
            const alreadyCancelled = freshOrder.status === 'CANCELADO';
            const wasStockDeducted = !alreadyCancelled && Boolean(freshOrder.isStockDeducted && !freshOrder.isHistoricalPreAudit);
            if (wasStockDeducted && Array.isArray(freshOrder.items)) {
                for (const item of freshOrder.items) {
                    if (item.stockDeducted === false) continue;
                    const qty = Math.max(0, (Number(item.quantity) || 1) - (Number(item.returnedQty) || 0));
                    if (qty <= 0) continue;
                    itemsToRestore.push({
                        id: item.id,
                        name: item.name || item.id,
                        qty,
                        color: item.color,
                        capacity: item.capacity,
                        branch: item.linkedBranch || 'bodega'
                    });
                }
            }

            const refundAmount = Number(freshOrder.netAmount) || Number(freshOrder.amountPaid) || Number(freshOrder.total) || 0;
            let accRef = null;
            let accSnap = null;
            if (!alreadyCancelled && refundAmount > 0 && freshOrder.paymentAccountId && freshOrder.paymentStatus !== 'REFUNDED') {
                accRef = doc(db, "accounts", freshOrder.paymentAccountId);
                accSnap = await t.get(accRef);
            }

            const remRef = doc(db, "remissions", orderId);
            const remSnap = await t.get(remRef);

            if (accSnap && accSnap.exists()) {
                const curBal = Number(accSnap.data().balance) || 0;
                t.update(accRef, { balance: Math.max(0, curBal - refundAmount) });

                const expenseRef = doc(collection(db, "expenses"));
                t.set(expenseRef, {
                    amount: refundAmount,
                    category: "Cancelaciones / Anulaciones",
                    description: `Reverso por cancelación de orden #${ordNum}`,
                    paymentMethod: accSnap.data().name || freshOrder.paymentMethod || 'MercadoLibre',
                    supplierName: freshOrder.userName || 'Cliente ML',
                    date: serverTimestamp(),
                    createdAt: serverTimestamp(),
                    type: 'EXPENSE',
                    orderId: orderId
                });
            }

            t.update(oRef, {
                status: 'CANCELADO',
                cancellationPendingConfirm: false,
                cancellationConfirmed: true,
                cancellationConfirmedBy: freshOrder.cancellationConfirmedBy || userName,
                cancellationConfirmedAt: freshOrder.cancellationConfirmedAt || serverTimestamp(),
                cancellationRetainedInWarehouse: true,
                cancelledWithoutStockReturn: itemsToRestore.length === 0,
                paymentStatus: 'REFUNDED',
                isStockDeducted: false,
                alistamientoDraft: null,
                updatedAt: serverTimestamp()
            });

            if (remSnap.exists()) {
                t.update(remRef, { status: 'CANCELADO', updatedAt: serverTimestamp() });
            }
        });

        // 2. Revertir stock a bodega (garantizado una sola vez gracias a la transaccion previa)
        const stockWarnings = [];
        for (const item of itemsToRestore) {
            try {
                await safeAdjustStock(item.id, item.qty, item.color, item.capacity, 'DEVOLUCION_CANCELACION', `Devolución por confirmación de cancelación del pedido #${ordNum}`, item.branch);
            } catch (stkErr) {
                console.error(`[ConfirmCancel] Error restaurando stock de ${item.id}:`, stkErr);
                stockWarnings.push(`${item.name}: ${stkErr?.message || stkErr}`);
            }
        }

        // 3. Liberar seriales legítimos a AVAILABLE (sin borrar información en el pedido)
        try {
            const linkedSerials = await getDocs(query(collection(db, "product_serials"), where("orderId", "==", orderId)));
            if (!linkedSerials.empty) {
                const batchSerials = writeBatch(db);
                linkedSerials.forEach(d => {
                    const data = d.data();
                    if (isRegularizedSerial(data)) {
                        batchSerials.delete(d.ref);
                    } else {
                        batchSerials.update(d.ref, {
                            status: 'AVAILABLE',
                            orderId: null,
                            orderInternalNumber: null,
                            clientName: null,
                            clientPhone: null,
                            dispatchedAt: null,
                            returnedAt: serverTimestamp(),
                            updatedAt: serverTimestamp(),
                            notes: 'Liberado por confirmación de retención en cancelación'
                        });
                    }
                });
                await batchSerials.commit();
            }
        } catch (errSerials) {
            console.warn("Error liberando seriales en confirmOrderCancellation:", errSerials);
        }

        clearDraftSerials(orderId);
        notifyOrderPatchedLocally(orderId, {
            status: 'CANCELADO',
            cancellationPendingConfirm: false,
            cancellationConfirmed: true,
            cancellationRetainedInWarehouse: true,
            isStockDeducted: false,
            paymentStatus: 'REFUNDED'
        });

        if (stockWarnings.length > 0) {
            alert(`Cancelación confirmada, pero hubo advertencias al restaurar stock:\n- ${stockWarnings.join('\n- ')}`);
        } else {
            showActionToast("Cancelación confirmada exitosamente. Stock y seriales liberados a inventario disponible.", "success");
        }

        const modal = getEl('order-modal');
        if (modal && !modal.classList.contains('hidden')) {
            modal.classList.add('hidden');
        }
    } catch (err) {
        console.error("Error confirmando cancelación:", err);
        if (String(err?.message || '').includes('confirmada previamente')) {
            notifyOrderPatchedLocally(orderId, {
                status: 'CANCELADO',
                cancellationPendingConfirm: false,
                cancellationConfirmed: true,
                isStockDeducted: false
            });
            showActionToast("Esta cancelación ya había sido confirmada. Vista sincronizada.", "info");
        } else {
            alert("Error al confirmar la cancelación: " + (err.message || err));
        }
    } finally {
        inFlightCancelOrders.delete(orderId);
    }
}

// ==========================================================================
// CANCELACIÓN INDIVIDUAL DE PEDIDOS MERCADO ENVÍOS FULL (CERO RETORNO A BODEGA)
// ==========================================================================
export async function confirmFullOrderCancellation(orderId) {
    if (!orderId) return;
    if (inFlightCancelOrders.has(orderId)) return;
    inFlightCancelOrders.add(orderId);

    try {
        const oSnap = await getDoc(doc(db, "orders", orderId));
        if (!oSnap.exists()) {
            alert("No se encontró el pedido en la base de datos.");
            return;
        }

        const o = oSnap.data();
        if (o.status === 'CANCELADO' && o.cancellationConfirmed && !o.cancellationPendingConfirm) {
            notifyOrderPatchedLocally(orderId, {
                status: 'CANCELADO',
                cancellationPendingConfirm: false,
                cancellationConfirmed: true,
                isStockDeducted: false
            });
            showActionToast("La cancelación de este pedido Full ya estaba confirmada.", "info");
            return;
        }

        const ordNum = o.internalOrderNumber || orderId;

        const confirmMsg = 
            `Confirmar Cancelación de Pedido Mercado Envíos FULL #${ordNum}:\n\n` +
            "Este pedido es gestionado directamente por Mercado Libre Full.\n\n" +
            "Garantía de Inventario:\n" +
            "• NO se devolverá ni sumará ninguna unidad a la bodega física local (0 retorno).\n" +
            "• El inventario de bodega se mantiene intacto y sin descuadres.\n" +
            "• La orden pasará a estado CANCELADO y se cerrará la alerta pendiente.\n\n" +
            "¿Deseas confirmar la cancelación de este pedido Full?";

        if (!confirm(confirmMsg)) return;

        const userName = auth.currentUser?.displayName || auth.currentUser?.email || 'Administrador';

        // 1. Transaccion atomica para actualizar orden y tesoreria sin duplicados
        await runTransaction(db, async (t) => {
            const oRef = doc(db, "orders", orderId);
            const freshSnap = await t.get(oRef);
            if (!freshSnap.exists()) throw new Error("El pedido no existe.");
            const freshOrder = freshSnap.data();
            if (freshOrder.status === 'CANCELADO' && freshOrder.cancellationConfirmed && !freshOrder.cancellationPendingConfirm) {
                throw new Error("Esta cancelación Full ya fue confirmada previamente.");
            }

            const refundAmount = Number(freshOrder.netAmount) || Number(freshOrder.amountPaid) || Number(freshOrder.total) || 0;
            let accRef = null;
            let accSnap = null;
            if (freshOrder.status !== 'CANCELADO' && refundAmount > 0 && freshOrder.paymentAccountId && freshOrder.paymentStatus !== 'REFUNDED') {
                accRef = doc(db, "accounts", freshOrder.paymentAccountId);
                accSnap = await t.get(accRef);
            }

            if (accSnap && accSnap.exists()) {
                const curBal = Number(accSnap.data().balance) || 0;
                t.update(accRef, { balance: Math.max(0, curBal - refundAmount) });

                const expenseRef = doc(collection(db, "expenses"));
                t.set(expenseRef, {
                    amount: refundAmount,
                    category: "Cancelaciones / Anulaciones",
                    description: `Reverso por cancelación de orden Full #${ordNum}`,
                    paymentMethod: accSnap.data().name || freshOrder.paymentMethod || 'MercadoLibre',
                    supplierName: freshOrder.userName || 'Cliente ML',
                    date: serverTimestamp(),
                    createdAt: serverTimestamp(),
                    type: 'EXPENSE',
                    orderId: orderId
                });
            }

            // IMPORTANTE: CERO MODIFICACION AL STOCK DE BODEGA LOCAL.
            t.update(oRef, {
                status: 'CANCELADO',
                statusDetail: 'CANCELADO_FULL_AUTOMATICO',
                cancellationPendingConfirm: false,
                cancellationConfirmed: true,
                cancellationConfirmedBy: freshOrder.cancellationConfirmedBy || userName,
                cancellationConfirmedAt: freshOrder.cancellationConfirmedAt || serverTimestamp(),
                cancellationRetainedInWarehouse: false,
                cancelledWithoutStockReturn: true,
                isStockDeducted: false,
                paymentStatus: 'REFUNDED',
                alistamientoDraft: null,
                updatedAt: serverTimestamp()
            });
        });

        // 2. Liberar seriales por si acaso tuviera alguno asignado erróneamente
        try {
            const linkedSerials = await getDocs(query(collection(db, "product_serials"), where("orderId", "==", orderId)));
            if (!linkedSerials.empty) {
                const batchSerials = writeBatch(db);
                linkedSerials.forEach(d => {
                    const data = d.data();
                    if (isRegularizedSerial(data)) {
                        batchSerials.delete(d.ref);
                    } else {
                        batchSerials.update(d.ref, {
                            status: 'AVAILABLE',
                            orderId: null,
                            orderInternalNumber: null,
                            clientName: null,
                            clientPhone: null,
                            dispatchedAt: null,
                            returnedAt: serverTimestamp(),
                            updatedAt: serverTimestamp(),
                            notes: 'Liberado por cancelación de orden Full'
                        });
                    }
                });
                await batchSerials.commit();
            }
        } catch (errSerials) {
            console.warn("Error liberando seriales en confirmFullOrderCancellation:", errSerials);
        }

        clearDraftSerials(orderId);
        notifyOrderPatchedLocally(orderId, {
            status: 'CANCELADO',
            cancellationPendingConfirm: false,
            cancellationConfirmed: true,
            isStockDeducted: false,
            paymentStatus: 'REFUNDED'
        });
        showActionToast(`Orden Full #${ordNum} cancelada exitosamente sin modificar inventario local.`, "success");

        const modal = getEl('order-modal');
        if (modal && !modal.classList.contains('hidden')) {
            modal.classList.add('hidden');
        }
    } catch (err) {
        console.error("Error confirmando cancelación Full:", err);
        alert("Error al confirmar la cancelación Full: " + (err.message || err));
    } finally {
        inFlightCancelOrders.delete(orderId);
    }
}

// ==========================================================================
// CANCELACIÓN MASIVA SEGURA DE TODAS LAS ÓRDENES FULL PENDIENTES (0 RETORNO)
// ==========================================================================
export async function cancelAllPendingFullOrders() {
    try {
        const userName = auth.currentUser?.displayName || auth.currentUser?.email || 'Administrador';

        const pendingMap = new Map();

        // 1. Buscar en memoria local si existe
        if (Array.isArray(window.adminOrdersCache)) {
            window.adminOrdersCache.forEach(o => {
                const isFull = Boolean(o.isFull || o.isMlFull || o.logisticType === 'fulfillment');
                const isPending = o.status !== 'CANCELADO' && !o.cancellationConfirmed && (o.cancellationPendingConfirm === true || o.status === 'CANCELACION_PENDIENTE');
                if (isFull && isPending) {
                    pendingMap.set(o.id, o);
                }
            });
        }

        // 2. Consultar en vivo en Firestore
        try {
            const q1 = query(collection(db, "orders"), where("status", "==", "CANCELACION_PENDIENTE"));
            const s1 = await getDocs(q1);
            s1.forEach(d => {
                const o = { id: d.id, ...d.data() };
                const isFull = Boolean(o.isFull || o.isMlFull || o.logisticType === 'fulfillment');
                if (isFull && o.status !== 'CANCELADO') {
                    pendingMap.set(d.id, o);
                }
            });

            const q2 = query(collection(db, "orders"), where("cancellationPendingConfirm", "==", true));
            const s2 = await getDocs(q2);
            s2.forEach(d => {
                const o = { id: d.id, ...d.data() };
                const isFull = Boolean(o.isFull || o.isMlFull || o.logisticType === 'fulfillment');
                if (isFull && o.status !== 'CANCELADO') {
                    pendingMap.set(d.id, o);
                }
            });
        } catch (fetchErr) {
            console.warn("Consulta Firestore para órdenes Full:", fetchErr);
        }

        const pendingList = Array.from(pendingMap.values());
        if (pendingList.length === 0) {
            if (typeof showActionToast === 'function') {
                showActionToast("No hay órdenes de Mercado Envíos Full pendientes de cancelación.", "info");
            } else {
                alert("No hay órdenes de Mercado Envíos Full pendientes de cancelación.");
            }
            return;
        }

        const listPreview = pendingList.map(o => `#${o.internalOrderNumber || o.id.slice(0, 8)}`).join(', ');
        const confirmMsg = 
            `CANCELACIÓN MASIVA SEGURA DE PEDIDOS FULL (${pendingList.length} pedidos):\n\n` +
            `Pedidos encontrados: ${listPreview}\n\n` +
            "Garantía de Inventario:\n" +
            "• Mercado Libre administra el stock físico en sus almacenes Full.\n" +
            "• CERO (0) unidades retornarán a la bodega física local (inventario local intacto).\n" +
            "• Todas las órdenes pasarán a estado CANCELADO de inmediato.\n\n" +
            `¿Deseas cancelar los ${pendingList.length} pedidos Full ahora?`;

        if (!confirm(confirmMsg)) return;

        let batch = writeBatch(db);
        let batchCount = 0;

        for (const o of pendingList) {
            const ordRef = doc(db, "orders", o.id);
            batch.update(ordRef, {
                status: 'CANCELADO',
                statusDetail: 'CANCELADO_FULL_AUTOMATICO',
                cancellationPendingConfirm: false,
                cancellationConfirmed: true,
                cancellationConfirmedBy: userName,
                cancellationConfirmedAt: serverTimestamp(),
                cancellationRetainedInWarehouse: false,
                cancelledWithoutStockReturn: true,
                isStockDeducted: false,
                paymentStatus: 'REFUNDED',
                alistamientoDraft: null,
                updatedAt: serverTimestamp()
            });

            clearDraftSerials(o.id);
            batchCount++;

            if (batchCount >= 400) {
                await batch.commit();
                batch = writeBatch(db);
                batchCount = 0;
            }
        }

        if (batchCount > 0) {
            await batch.commit();
        }

        for (const o of pendingList) {
            notifyOrderPatchedLocally(o.id, {
                status: 'CANCELADO',
                cancellationPendingConfirm: false,
                cancellationConfirmed: true,
                isStockDeducted: false,
                cancelledWithoutStockReturn: true,
                paymentStatus: 'REFUNDED'
            });
        }

        const msg = `Se cancelaron ${pendingList.length} orden(es) Full de forma segura. El inventario local no fue alterado.`;
        if (typeof showActionToast === 'function') {
            showActionToast(msg, "success", 5000);
        } else {
            alert(msg);
        }

        const modal = getEl('order-modal');
        if (modal && !modal.classList.contains('hidden')) {
            modal.classList.add('hidden');
        }
    } catch (err) {
        console.error("Error en cancelAllPendingFullOrders:", err);
        alert("Error al cancelar órdenes Full pendientes: " + err.message);
    }
}

export async function reportCancellationConflict(orderId) {
    if (!orderId) return;
    const confirmMsg = 
        "Atención: Este pedido ya fue entregado a la transportadora.\n\n" +
        "Se registrará la alerta de conflicto para iniciar reclamo en MercadoLibre y cobrar el valor del producto o recuperar el paquete.\n\n" +
        "¿Deseas reportar el conflicto?";

    if (!confirm(confirmMsg)) return;

    try {
        const userName = auth.currentUser?.displayName || auth.currentUser?.email || 'Usuario';
        await updateDoc(doc(db, "orders", orderId), {
            status: 'DESPACHADO',
            cancellationPendingConfirm: false,
            cancellationConfirmed: true,
            cancellationConflict: true,
            cancellationConflictAt: serverTimestamp(),
            cancellationConflictBy: userName,
            cancellationConflictNote: 'Despachado en bodega antes de la cancelación en MercadoLibre. Requiere gestión de cobro ante la plataforma.',
            updatedAt: serverTimestamp()
        });

        notifyOrderPatchedLocally(orderId, {
            status: 'DESPACHADO',
            cancellationPendingConfirm: false,
            cancellationConfirmed: true,
            cancellationConflict: true
        });
        showActionToast("Conflicto registrado. La orden se mantiene como DESPACHADA.", "info");

        const modal = getEl('order-modal');
        if (modal && !modal.classList.contains('hidden')) {
            modal.classList.add('hidden');
        }
    } catch (err) {
        console.error("Error reportando conflicto:", err);
        alert("Error al reportar conflicto: " + err.message);
    }
}

function injectEditModalHtml() {
    if (getEl('edit-order-modal')) return;
    const html = `
    <div id="edit-order-modal" class="fixed inset-0 z-[100] hidden flex items-center justify-center p-4 sm:p-6 bg-slate-900/95">
        <div class="relative bg-white w-full max-w-4xl rounded-[2.5rem] shadow-2xl flex flex-col max-h-[95vh] overflow-hidden">
            <div class="px-8 py-6 border-b border-gray-100 flex justify-between items-center bg-brand-cyan shrink-0">
                <h3 class="text-xl font-black uppercase text-brand-black flex items-center gap-2">
                    <i class="fa-solid fa-pen-to-square"></i> <span id="eo-modal-title-text">Editar Orden</span>
                </h3>
                <button onclick="document.getElementById('edit-order-modal').classList.add('hidden')" class="w-8 h-8 rounded-full bg-black/10 hover:bg-black/20 text-brand-black transition flex items-center justify-center"><i class="fa-solid fa-xmark"></i></button>
            </div>
            
            <div class="p-8 flex-1 overflow-y-auto custom-scroll space-y-6">
                
                <!-- Datos del Cliente y Entrega -->
                <div class="bg-slate-50 rounded-2xl border border-gray-100 p-4">
                    <h4 class="text-[9px] font-black text-brand-black uppercase tracking-widest mb-3 border-b border-gray-200 pb-2 flex items-center gap-1.5">
                        <i class="fa-solid fa-user text-brand-cyan"></i> Información del Cliente y Entrega
                    </h4>
                    <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 text-xs">
                        <div>
                            <label class="text-[8px] font-black text-gray-400 uppercase tracking-wider block mb-1">Nombre Cliente</label>
                            <input type="text" id="eo-client-name" placeholder="Nombre completo" class="w-full bg-white border border-gray-200 rounded-xl p-2.5 font-bold outline-none focus:border-brand-cyan text-brand-black">
                        </div>
                        <div>
                            <label class="text-[8px] font-black text-gray-400 uppercase tracking-wider block mb-1">Teléfono / WhatsApp</label>
                            <input type="text" id="eo-client-phone" placeholder="Ej: 3001234567" class="w-full bg-white border border-gray-200 rounded-xl p-2.5 font-bold outline-none focus:border-brand-cyan text-brand-black">
                        </div>
                        <div>
                            <label class="text-[8px] font-black text-gray-400 uppercase tracking-wider block mb-1">Ciudad</label>
                            <input type="text" id="eo-client-city" placeholder="Ciudad de entrega" class="w-full bg-white border border-gray-200 rounded-xl p-2.5 font-bold outline-none focus:border-brand-cyan text-brand-black">
                        </div>
                        <div class="sm:col-span-2">
                            <label class="text-[8px] font-black text-gray-400 uppercase tracking-wider block mb-1">Dirección de Entrega</label>
                            <input type="text" id="eo-client-address" placeholder="Dirección completa" class="w-full bg-white border border-gray-200 rounded-xl p-2.5 font-bold outline-none focus:border-brand-cyan text-brand-black">
                        </div>
                        <div class="sm:col-span-2 lg:col-span-1">
                            <label class="text-[8px] font-black text-gray-400 uppercase tracking-wider block mb-1">Notas / Observaciones</label>
                            <input type="text" id="eo-order-notes" placeholder="Notas internas o entrega" class="w-full bg-white border border-gray-200 rounded-xl p-2.5 font-bold outline-none focus:border-brand-cyan text-brand-black">
                        </div>
                    </div>
                </div>

                <div class="relative">
                    <label class="text-[9px] font-black text-gray-400 uppercase tracking-widest mb-2 block">Agregar Producto al Pedido</label>
                    <input type="text" id="eo-search-prod" placeholder="Buscar por nombre o SKU..." class="w-full bg-slate-50 border border-gray-200 rounded-xl p-3 text-xs font-bold outline-none focus:border-brand-cyan">
                    <div id="eo-search-results" class="absolute top-full left-0 w-full mt-1 bg-white border border-gray-200 rounded-xl shadow-xl hidden max-h-48 overflow-y-auto z-50 p-2"></div>
                </div>

                <div class="bg-slate-50 rounded-2xl border border-gray-100 p-4">
                    <h4 class="text-[9px] font-black text-brand-black uppercase tracking-widest mb-3 border-b border-gray-200 pb-2">Contenido de la Orden</h4>
                    <div id="eo-items-list" class="space-y-3"></div>
                </div>

                <div class="flex justify-end gap-6 items-start pt-4">
                    <div class="flex items-center gap-2 mt-[26px]">
                        <input type="checkbox" id="eo-apply-4x1000" class="w-4 h-4 rounded text-brand-cyan border-gray-300 cursor-pointer">
                        <label class="text-[9px] font-black text-gray-400 uppercase tracking-widest cursor-pointer" for="eo-apply-4x1000">Cobrar 4x1000</label>
                    </div>
                    <div>
                        <label class="text-[9px] font-black text-gray-400 uppercase tracking-widest block mb-1">Costo de Envío</label>
                        <input type="text" id="eo-shipping-cost" class="w-32 bg-slate-50 border border-gray-200 rounded-lg p-2 text-sm font-black text-right outline-none focus:border-brand-cyan">
                    </div>
                    <div class="text-right">
                        <p class="text-[9px] font-black text-brand-black uppercase tracking-widest mb-1">Nuevo Total</p>
                        <h4 id="eo-total-display" class="text-3xl font-black text-brand-cyan leading-none">$0</h4>
                    </div>
                </div>
            </div>
            
            <div class="p-6 bg-slate-50 border-t border-gray-100 flex justify-end gap-3 shrink-0">
                <button onclick="document.getElementById('edit-order-modal').classList.add('hidden')" class="px-6 py-3 text-[10px] font-black text-gray-500 uppercase tracking-widest hover:text-brand-black transition">Cancelar</button>
                <button id="btn-save-edited-order" class="px-8 py-3 bg-brand-black text-white rounded-xl text-[10px] font-black uppercase tracking-widest hover:shadow-lg hover:bg-brand-cyan hover:text-brand-black transition flex items-center gap-2">
                    <i class="fa-solid fa-save"></i> Guardar Cambios
                </button>
            </div>
        </div>
    </div>`;
    document.body.insertAdjacentHTML('beforeend', html);
    
    getEl('eo-shipping-cost').addEventListener('input', (e) => {
        const val = parseCurrency(e.target.value);
        e.target.value = formatCurrency(val);
        calculateEditTotals();
    });
    
    getEl('eo-apply-4x1000').addEventListener('change', calculateEditTotals);
    getEl('btn-save-edited-order').onclick = saveEditedOrder;

    const sInp = getEl('eo-search-prod');
    const sRes = getEl('eo-search-results');
    sInp.addEventListener('input', (e) => {
        const term = normalizeText(e.target.value);
        sRes.innerHTML = "";
        const words = term.split(/\s+/).filter(Boolean);
        const filtered = editProductsCache.filter(p => {
            const str = normalizeText(`${p.name || ''} ${p.sku || ''} ${p.brand || ''} ${p.searchStr || ''}`);
            return words.every(w => str.includes(w));
        });
        if(filtered.length === 0) sRes.innerHTML = `<p class="p-3 text-[10px] font-bold text-gray-400 text-center uppercase">No encontrado</p>`;
        else {
            filtered.slice(0,10).forEach(p => {
                const isOutOfStock = p.stock <= 0;
                const d = document.createElement('div');
                d.className = `p-2 flex items-center justify-between border-b border-gray-50 last:border-0 ${isOutOfStock ? 'opacity-50' : 'hover:bg-cyan-50 cursor-pointer'}`;
                d.innerHTML = `<div class="text-[10px] font-black uppercase text-brand-black truncate">${p.name} <span class="text-[9px] text-gray-400 font-bold block">Stock: ${p.stock||0}</span></div><div class="text-[10px] font-bold">${formatCurrency(p.price)}</div>`;
                if(!isOutOfStock) {
                    d.onmousedown = () => {
                        editItems.push({
                            id: p.id, name: p.name, price: p.price, quantity: 1, 
                            image: p.mainImage || p.image || (p.images ? p.images[0] : ''),
                            color: p.definedColors && p.definedColors.length > 0 ? p.definedColors[0] : null,
                            capacity: p.definedCapacities && p.definedCapacities.length > 0 ? p.definedCapacities[0] : null
                        });
                        sInp.value = ""; sRes.classList.add('hidden');
                        renderEditItems();
                    };
                }
                sRes.appendChild(d);
            });
        }
        sRes.classList.remove('hidden');
    });
    document.addEventListener('click', (e) => { if (!sInp.contains(e.target) && !sRes.contains(e.target)) sRes.classList.add('hidden'); });
}

function openEditOrderModal(order) {
    if (!order) return;
    if (!isProductsSubscribed && typeof AdminStore !== 'undefined' && AdminStore.subscribeToProducts) {
        AdminStore.subscribeToProducts(p => editProductsCache = p || []);
        isProductsSubscribed = true;
    }

    injectEditModalHtml();
    editOrderOriginal = JSON.parse(JSON.stringify(order));
    editItems = (order.items || []).map(i => ({
        ...i,
        id: i.id || '',
        name: i.name || 'Producto',
        price: Number(i.price) || 0,
        quantity: Number(i.quantity) || 1,
        color: i.color || null,
        capacity: i.capacity || null,
        image: i.image || i.mainImage || '',
        sns: Array.isArray(i.sns) ? [...i.sns] : []
    }));
    
    // Título dinámico
    const titleEl = getEl('eo-modal-title-text');
    if (titleEl) {
        const num = order.internalOrderNumber ? `#${order.internalOrderNumber}` : (order.id ? `#${order.id.slice(0,6)}` : '');
        const isAlistado = order.status === 'ALISTADO';
        titleEl.innerHTML = `Editar Orden ${num} ${isAlistado ? '<span class="text-[10px] bg-blue-100 text-blue-800 border border-blue-200 px-2 py-0.5 rounded-md ml-2 font-black uppercase tracking-wider">Alistada</span>' : ''}`;
    }

    // Cargar datos de cliente y entrega
    if (getEl('eo-client-name')) getEl('eo-client-name').value = order.userName || order.clientName || order.buyerInfo?.name || '';
    if (getEl('eo-client-phone')) getEl('eo-client-phone').value = order.phone || order.clientPhone || order.buyerInfo?.phone || '';
    const addr = order.shippingData?.address || order.address || '';
    if (getEl('eo-client-address')) getEl('eo-client-address').value = (addr === 'Retiro en Tienda / Local' || addr === 'Retiro en Local') ? '' : addr;
    if (getEl('eo-client-city')) getEl('eo-client-city').value = order.shippingData?.city || order.city || '';
    if (getEl('eo-order-notes')) getEl('eo-order-notes').value = order.notes || order.shippingData?.notes || '';

    const shippingEl = getEl('eo-shipping-cost');
    if (shippingEl) shippingEl.value = formatCurrency(order.shippingCost || 0);
    const apply4x1000El = getEl('eo-apply-4x1000');
    if (apply4x1000El) apply4x1000El.checked = (order.tax4x1000 > 0);

    renderEditItems();
    getEl('edit-order-modal').classList.remove('hidden');
}

function renderEditItems() {
    const list = getEl('eo-items-list');
    if (!list) return;
    list.innerHTML = "";
    if (editItems.length === 0) list.innerHTML = `<p class="text-xs text-gray-400 text-center py-4 font-bold">No hay productos. Busca uno arriba para agregar.</p>`;
    
    editItems.forEach((item, idx) => {
        const product = editProductsCache.find(p => p.id === item.id);
        
        let colorHtml = '';
        if (product) {
            let colors = product.definedColors || [];
            if (colors.length === 0 && product.combinations) colors = product.combinations.map(c => c.color).filter(c=>c);
            colors = [...new Set(colors)];
            
            if (colors.length > 0) {
                colorHtml = `<select data-idx="${idx}" class="e-color w-full bg-slate-50 border border-gray-200 rounded p-1.5 text-[9px] font-bold text-gray-600 outline-none focus:border-brand-cyan mb-1 cursor-pointer appearance-none">
                    <option value="">Color...</option>
                    ${colors.map(c => `<option value="${c}" ${c === item.color ? 'selected' : ''}>${c}</option>`).join('')}
                </select>`;
            }
        }
        if (!colorHtml && item.color) {
            colorHtml = `<div class="text-[9px] font-bold text-gray-500 py-1 px-1.5 bg-slate-50 rounded border border-gray-100 truncate">Color: ${item.color}</div>`;
        }

        let capHtml = '';
        if (product) {
            let caps = product.definedCapacities || [];
            if (caps.length === 0 && product.capacities) caps = product.capacities.map(c => c.label);
            caps = [...new Set(caps)];
            
            if (caps.length > 0) {
                capHtml = `<select data-idx="${idx}" class="e-capacity w-full bg-slate-50 border border-gray-200 rounded p-1.5 text-[9px] font-bold text-gray-600 outline-none focus:border-brand-cyan cursor-pointer appearance-none">
                    <option value="">Capacidad...</option>
                    ${caps.map(c => `<option value="${c}" ${c === item.capacity ? 'selected' : ''}>${c}</option>`).join('')}
                </select>`;
            }
        }
        if (!capHtml && item.capacity) {
            capHtml = `<div class="text-[9px] font-bold text-gray-500 py-1 px-1.5 bg-slate-50 rounded border border-gray-100 truncate">Capacidad: ${item.capacity}</div>`;
        }

        const div = document.createElement('div');
        div.className = "flex items-start gap-3 bg-white p-3 rounded-xl border border-gray-200 shadow-sm";
        div.innerHTML = `
            <img src="${item.image || item.mainImage || 'https://placehold.co/40'}" class="w-12 h-12 rounded border border-gray-100 object-cover shrink-0">
            <div class="flex-1 min-w-0">
                <p class="text-[10px] font-black uppercase text-brand-black truncate mb-2">${item.name}</p>
                <div class="grid grid-cols-2 gap-2">
                    ${colorHtml}
                    ${capHtml}
                </div>
            </div>
            <div class="flex items-center gap-2 shrink-0 self-center">
                <div>
                    <label class="text-[8px] text-gray-400 font-bold block text-center mb-1">Cant.</label>
                    <input type="number" min="1" value="${item.quantity}" data-idx="${idx}" class="e-qty w-12 bg-slate-50 border border-gray-200 rounded p-2 text-xs font-black text-center outline-none focus:border-brand-cyan">
                </div>
                <div>
                    <label class="text-[8px] text-gray-400 font-bold block text-center mb-1">Precio Uni.</label>
                    <input type="text" value="${formatCurrency(item.price)}" data-idx="${idx}" class="e-price w-24 bg-slate-50 border border-gray-200 rounded p-2 text-xs font-bold text-right outline-none focus:border-brand-cyan">
                </div>
                <button class="e-remove w-8 h-8 mt-[18px] bg-red-50 text-red-500 rounded hover:bg-red-500 hover:text-white transition flex items-center justify-center shadow-sm" data-idx="${idx}"><i class="fa-solid fa-trash-can text-xs"></i></button>
            </div>
        `;
        list.appendChild(div);
    });

    document.querySelectorAll('.e-color').forEach(sel => sel.onchange = (e) => editItems[e.target.dataset.idx].color = e.target.value);
    document.querySelectorAll('.e-capacity').forEach(sel => sel.onchange = (e) => editItems[e.target.dataset.idx].capacity = e.target.value);

    document.querySelectorAll('.e-qty').forEach(inp => inp.onchange = (e) => {
        const val = parseInt(e.target.value, 10);
        editItems[e.target.dataset.idx].quantity = (val && val > 0) ? val : 1;
        e.target.value = editItems[e.target.dataset.idx].quantity;
        calculateEditTotals();
    });

    document.querySelectorAll('.e-price').forEach(inp => {
        inp.oninput = (e) => {
            const val = parseCurrency(e.target.value);
            e.target.value = formatCurrency(val);
            editItems[e.target.dataset.idx].price = isNaN(val) ? 0 : val;
            calculateEditTotals();
        };
        inp.onfocus = (e) => e.target.select();
    });

    document.querySelectorAll('.e-remove').forEach(btn => btn.onclick = (e) => {
        const idx = e.currentTarget.dataset.idx;
        editItems.splice(idx, 1);
        renderEditItems();
    });

    calculateEditTotals();
}

function calculateEditTotals() {
    const shippingEl = getEl('eo-shipping-cost');
    const apply4x1000El = getEl('eo-apply-4x1000');
    const shipping = shippingEl ? parseCurrency(shippingEl.value) : 0;
    const subtotal = editItems.reduce((acc, i) => acc + ((Number(i.price) || 0) * (Number(i.quantity) || 1)), 0);
    let baseTotal = subtotal + shipping;
    
    let tax4x1000 = 0;
    if (apply4x1000El && apply4x1000El.checked) {
        tax4x1000 = Math.round(baseTotal * 0.004);
    }
    
    const total = baseTotal + tax4x1000;
    
    const display = getEl('eo-total-display');
    if (display) {
        if (tax4x1000 > 0) {
            display.innerHTML = `${formatCurrency(total)} <span class="block text-[12px] font-bold text-purple-500 mt-2 tracking-widest">+ ${formatCurrency(tax4x1000)} (Impuesto 4x1000)</span>`;
        } else {
            display.textContent = formatCurrency(total);
        }
    }
}

async function saveEditedOrder() {
    if (!editOrderOriginal) return;
    if (editItems.length === 0) return alert("La orden debe tener al menos un producto.");
    if (!confirm("¿Estás seguro de modificar esta orden?\n\nEl stock de los productos y los valores se ajustarán automáticamente.")) return;

    const btn = getEl('btn-save-edited-order');
    const originalText = btn ? btn.innerHTML : '<i class="fa-solid fa-save"></i> Guardar Cambios';
    if (btn) {
        btn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin"></i> Verificando inventario...';
        btn.disabled = true;
    }

    const appliedDeltas = [];
    let targetBranch = 'bodega';

    try {
        const liveOrderSnap = await getDoc(doc(db, "orders", editOrderOriginal.id));
        if (!liveOrderSnap.exists()) throw new Error("La orden ya no existe en la base de datos.");
        const liveOrder = liveOrderSnap.data();

        if (liveOrder.status === 'CANCELADO' || liveOrder.status === 'DEVUELTO') {
            throw new Error(`No se puede editar una orden en estado ${liveOrder.status}.`);
        }

        const isFullOrder = Boolean(liveOrder.isFull || liveOrder.isMlFull || liveOrder.logisticType === 'fulfillment');
        targetBranch = isFullOrder ? 'full' : 'bodega';
        const orderHasStockDeducted = liveOrder.isStockDeducted === true || (liveOrder.source === 'MANUAL' && liveOrder.isStockDeducted !== false);

        const oldItems = liveOrder.items || editOrderOriginal.items || [];
        const newItems = editItems;
        const newShipping = parseCurrency(getEl('eo-shipping-cost')?.value || 0);
        const newSubtotal = newItems.reduce((acc, i) => acc + ((Number(i.price) || 0) * (Number(i.quantity) || 1)), 0);
        let baseTotal = newSubtotal + newShipping;
        let newTax4x1000 = getEl('eo-apply-4x1000')?.checked ? Math.round(baseTotal * 0.004) : 0;
        const newTotal = baseTotal + newTax4x1000;

        if (orderHasStockDeducted) {
            const deltaMap = {};

            oldItems.forEach(item => {
                if (item.stockDeducted === false) return;
                const remainingQty = Math.max(0, Number(item.quantity || 1) - Number(item.returnedQty || 0));
                const k = `${item.id}|${item.color||''}|${item.capacity||''}`;
                if (!deltaMap[k]) deltaMap[k] = { id: item.id, color: item.color, capacity: item.capacity, name: item.name || '', delta: 0 };
                deltaMap[k].delta += remainingQty;
            });

            newItems.forEach(item => {
                if (item.stockDeducted === false) return;
                const remainingQty = Math.max(0, Number(item.quantity || 1) - Number(item.returnedQty || 0));
                const k = `${item.id}|${item.color||''}|${item.capacity||''}`;
                if (!deltaMap[k]) deltaMap[k] = { id: item.id, color: item.color, capacity: item.capacity, name: item.name || '', delta: 0 };
                deltaMap[k].delta -= remainingQty;
            });

            const getBranchAvail = (entity) => {
                if (entity.branchStock && typeof entity.branchStock === 'object' && entity.branchStock[targetBranch] !== undefined) {
                    return Math.max(0, Number(entity.branchStock[targetBranch]) || 0);
                }
                if (targetBranch === 'bodega') {
                    const f = Number(entity.branchStock?.full) || 0;
                    return Math.max(0, (Number(entity.stock) || 0) - f);
                }
                return 0;
            };

            // 1. VALIDACIÓN PREVIA DE DISPONIBILIDAD EN LA SUCURSAL CORRESPONDIENTE
            for (const key in deltaMap) {
                const sd = deltaMap[key];
                if (sd.delta < 0 && !isExternalOrUnknownProduct(sd.id)) {
                    const required = Math.abs(sd.delta);
                    const pSnap = await getDoc(doc(db, "products", sd.id));
                    if (pSnap.exists()) {
                        const pData = pSnap.data();
                        if (pData.combinations && pData.combinations.length > 0) {
                            const combo = pData.combinations.find(c =>
                                (c.color === sd.color || (!c.color && !sd.color)) &&
                                (c.capacity === sd.capacity || (!c.capacity && !sd.capacity))
                            );
                            if (combo) {
                                const avail = getBranchAvail(combo);
                                if (avail < required) {
                                    throw new Error(`Stock insuficiente en ${targetBranch} para la variante "${pData.name} (${sd.color || ''} ${sd.capacity || ''})". Disponibles: ${avail}, Solicitados adicionales: ${required}.`);
                                }
                            } else {
                                const avail = getBranchAvail(pData);
                                if (avail < required) {
                                    throw new Error(`Stock insuficiente en ${targetBranch} para "${pData.name}". Disponibles: ${avail}, Solicitados adicionales: ${required}.`);
                                }
                            }
                        } else {
                            const avail = getBranchAvail(pData);
                            if (avail < required) {
                                throw new Error(`Stock insuficiente en ${targetBranch} para "${pData.name}". Disponibles: ${avail}, Solicitados adicionales: ${required}.`);
                            }
                        }
                    }
                }
            }

            if (btn) btn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin"></i> Ajustando Inventario...';

            // 2. AJUSTE EFECTIVO DE INVENTARIO
            const editOrdNum = liveOrder.internalOrderNumber || editOrderOriginal.id;
            for (const key in deltaMap) {
                const sd = deltaMap[key];
                if (sd.delta !== 0) {
                    if (isExternalOrUnknownProduct(sd.id)) {
                        console.warn(`[Stock] Omitiendo ajuste para ítem sin producto local registrado: ${sd.id}`);
                        continue;
                    }
                    const editReason = sd.delta < 0 ? 'VENTA_PEDIDO' : 'DEVOLUCION_CANCELACION';
                    const editDetails = sd.delta < 0
                        ? `Modificación de pedido #${editOrdNum} (unidades adicionales vendidas: ${Math.abs(sd.delta)})`
                        : `Devolución de stock por modificación de pedido #${editOrdNum} (+${sd.delta} ud(s))`;
                    await safeAdjustStock(sd.id, sd.delta, sd.color, sd.capacity, editReason, editDetails, targetBranch);
                    appliedDeltas.push(sd);
                }
            }
        }

        const newClientName = getEl('eo-client-name')?.value.trim();
        const newClientPhone = getEl('eo-client-phone')?.value.trim();
        const newClientAddress = getEl('eo-client-address')?.value.trim();
        const newClientCity = getEl('eo-client-city')?.value.trim();
        const newOrderNotes = getEl('eo-order-notes')?.value.trim();

        // Ajustar seriales si se redujo la cantidad de algún producto
        newItems.forEach(item => {
            if (item.sns && Array.isArray(item.sns)) {
                item.sns = item.sns.slice(0, item.quantity);
            }
        });

        const updates = {
            items: newItems,
            subtotal: newSubtotal,
            shippingCost: newShipping,
            tax4x1000: newTax4x1000,
            total: newTotal,
            updatedAt: serverTimestamp(),
            lastEditedBy: auth.currentUser?.email || 'admin'
        };

        if (newClientName) {
            updates.userName = newClientName;
            updates.clientName = newClientName;
            if (editOrderOriginal.buyerInfo) {
                updates.buyerInfo = { ...(editOrderOriginal.buyerInfo || {}), name: newClientName };
            }
        }
        if (newClientPhone) {
            updates.phone = newClientPhone;
            updates.clientPhone = newClientPhone;
            if (editOrderOriginal.buyerInfo) {
                updates.buyerInfo = { ...(editOrderOriginal.buyerInfo || updates.buyerInfo || {}), phone: newClientPhone };
            }
        }
        if (newClientAddress) {
            updates.address = newClientAddress;
            updates.shippingData = { ...(editOrderOriginal.shippingData || {}), address: newClientAddress };
        }
        if (newClientCity) {
            updates.city = newClientCity;
            if (!updates.shippingData) updates.shippingData = { ...(editOrderOriginal.shippingData || {}) };
            updates.shippingData.city = newClientCity;
        }
        if (newOrderNotes !== undefined) {
            updates.notes = newOrderNotes;
            if (!updates.shippingData) updates.shippingData = { ...(editOrderOriginal.shippingData || {}) };
            updates.shippingData.notes = newOrderNotes;
        }

        await updateDoc(doc(db, "orders", editOrderOriginal.id), updates);
        
        const remRef = doc(db, "remissions", editOrderOriginal.id);
        const remSnap = await getDoc(remRef);
        if(remSnap.exists()) {
            const remUpdates = { items: newItems, total: newTotal, updatedAt: serverTimestamp() };
            if (newClientName) remUpdates.clientName = newClientName;
            if (newClientPhone) remUpdates.clientPhone = newClientPhone;
            if (newClientAddress) remUpdates.address = newClientAddress;
            if (newClientCity) remUpdates.city = newClientCity;
            await updateDoc(remRef, remUpdates);
        }

        alert("Orden editada y stock cuadrado con éxito.");
        getEl('edit-order-modal').classList.add('hidden');
        getEl('order-modal').classList.add('hidden'); 

        currentOrderData = null;

        if (window.switchTab) window.switchTab(window.currentTab || 'ACTIONABLE');
        else if (window.renderOrdersMemory) window.renderOrdersMemory();

    } catch(e) {
        console.error(e);
        // Rollback de deltas ya aplicados si fallo a mitad de proceso
        for (const sd of appliedDeltas) {
            try {
                await safeAdjustStock(sd.id, -sd.delta, sd.color, sd.capacity, 'AJUSTE_MANUAL', `Rollback por error al editar pedido #${editOrderOriginal.id}`, targetBranch);
            } catch (rbErr) {
                console.error("Error en rollback de edicion de pedido:", rbErr);
            }
        }
        const errMsg = e?.message || (typeof e === 'string' ? e : "Error inesperado");
        alert("Error al editar la orden: " + errMsg);
    } finally {
        if (btn) {
            btn.innerHTML = originalText;
            btn.disabled = false;
        }
    }
}


// --- 2. ACCIONES (ALISTAR / DESPACHAR) ---
export async function saveAlistamiento(onSuccess) {
    const orderIdToSave = currentOrderId || window.currentOrderId || currentOrderData?.id;
    if (!orderIdToSave) {
        showActionToast("No se encontró la orden activa para guardar alistamiento.", "error");
        return;
    }
    currentOrderId = orderIdToSave;
    const btn = getEl('btn-save-alistado');
    const originalText = btn ? btn.innerHTML : '<i class="fa-solid fa-floppy-disk text-base"></i>';
    if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin"></i>'; }
    try {
        const snap = await getDoc(doc(db, "orders", orderIdToSave));
        if (!snap.exists()) throw new Error("La orden no existe en la base de datos.");
        const orderData = snap.data();
        if (orderData.cancellationPendingConfirm || orderData.status === 'CANCELACION_PENDIENTE') {
            throw new Error("BLOQUEO DE SEGURIDAD: Esta orden fue cancelada en MercadoLibre. Debes confirmar la retencion antes de alistar o despachar.");
        }
        const items = orderData.items || [];

        const allSnsInOrder = [];
        const updatedItems = [];

        // 1. Recoger y validar seriales (avisa si algún campo está en blanco)
        for (let idx = 0; idx < items.length; idx++) {
            const item = items[idx];
            const qty = item.quantity || 1;
            const inputs = Array.from(document.querySelectorAll(`.sn-input[data-item-index="${idx}"]`));
            const sns = inputs.map(i => {
                const val = (i.value || '').trim().toUpperCase().replace(/[\/\\;\s]+$/, '');
                return isNoSerial(val) ? 'SIN-SERIAL' : val;
            });

            if (sns.length < qty) {
                throw new Error(`Debes ingresar los ${qty} seriales para el producto "${item.name || item.title || 'Producto'}".`);
            }

            const emptyIdx = sns.findIndex(s => !s);
            if (emptyIdx !== -1) {
                const emptyInput = inputs[emptyIdx];
                if (emptyInput) {
                    emptyInput.classList.add('border-red-500', 'bg-red-50');
                    emptyInput.focus();
                    setTimeout(() => emptyInput.classList.remove('border-red-500', 'bg-red-50'), 3500);
                }
                throw new Error(`Falta ingresar el serial (SN) de la unidad #${emptyIdx + 1} para "${item.name || item.title || 'Producto'}". Si el producto no tiene serial físico, pulsa "Marcar Sin Serial".`);
            }

            for (const sn of sns) {
                if (!isNoSerial(sn)) {
                    if (allSnsInOrder.some(x => !isNoSerial(x.sn) && x.sn === sn)) {
                        throw new Error(`El serial "${sn}" está duplicado en este pedido. Cada unidad debe tener un serial diferente.`);
                    }
                }
                allSnsInOrder.push({ 
                    sn, 
                    itemId: item.id, 
                    itemName: item.name || item.title || 'Producto', 
                    itemColor: item.color || null, 
                    itemCapacity: item.capacity || null,
                    sku: item.sku || ''
                });
            }

            updatedItems.push({ ...item, sns });
        }

        // 2. Validación estricta y detección de seriales a actualizar o regularizar
        const serialDocsToUpdate = [];
        const unregisteredSerials = [];

        for (const itemSn of allSnsInOrder) {
            // Opción 3: Si es SIN-SERIAL, no se consulta en product_serials ni genera documento individual
            if (isNoSerial(itemSn.sn)) {
                continue;
            }

            const q = query(
                collection(db, "product_serials"),
                where("serialNumber", "==", itemSn.sn)
            );
            const serialSnap = await getDocs(q);

            if (serialSnap.empty) {
                // Opción 1: Serial de inventario antiguo no registrado previamente en compras
                unregisteredSerials.push(itemSn);
                continue;
            }

            // Buscar si coincide con el productId del ítem
            const matchingDoc = serialSnap.docs.find(d => d.data().productId === itemSn.itemId);
            if (!matchingDoc) {
                const otherProduct = serialSnap.docs[0].data();
                throw new Error(`Error de Alistamiento:\nEl serial "${itemSn.sn}" pertenece a otro producto ("${otherProduct.productName || 'otro equipo'}"), no a "${itemSn.itemName}".`);
            }

            const sData = matchingDoc.data();

            // Si ya está despachado y no es esta misma orden
            if (sData.status === 'DISPATCHED' && sData.orderId && sData.orderId !== currentOrderId) {
                const prevOrderNum = sData.orderInternalNumber || sData.orderId.slice(0, 6).toUpperCase();
                const clientInfo = sData.clientName ? ` (Cliente: ${sData.clientName})` : '';
                throw new Error(`Error de Alistamiento:\nEl serial "${itemSn.sn}" ya fue despachado en la orden #${prevOrderNum}${clientInfo}. No se puede volver a despachar.`);
            }

            serialDocsToUpdate.push({ ref: matchingDoc.ref, sn: itemSn.sn });
        }

        // Opción 1: Si hay seriales no registrados en compras, confirmar su regularización sobre la marcha
        if (unregisteredSerials.length > 0) {
            const listMsg = unregisteredSerials.map(u => `• [${u.sn}] → ${u.itemName}`).join('\n');
            const confirmMsg = `REGULARIZACIÓN DE SERIALES ANTIGUOS:\n\nLos siguientes seriales no se encontraron registrados en compras previas:\n\n${listMsg}\n\n¿Deseas registrarlos automáticamente como "Inventario Inicial / Regularizado" y despacharlos en este pedido?`;
            
            const confirmed = window.confirm(confirmMsg);
            if (!confirmed) {
                throw new Error("Alistamiento cancelado por el usuario para verificar los seriales.");
            }
        }

        // 3. Si todo es válido: actualizar orden y seriales
        const now = new Date();
        const orderInternal = orderData.orderNumber || orderData.internalOrderNumber || currentOrderId.slice(0, 8).toUpperCase();
        const clientName = orderData.shippingData?.name || orderData.userName || orderData.customerName || 'Cliente';
        const clientPhone = orderData.shippingData?.phone || orderData.userPhone || '';

        // Buscar si esta orden tenía seriales previos que ya no están en esta lista (para liberarlos a AVAILABLE)
        const previousLinkedSerialsSnap = await getDocs(
            query(collection(db, "product_serials"), where("orderId", "==", currentOrderId))
        );

        const currentSnsList = allSnsInOrder.map(s => s.sn);
        const batch = writeBatch(db);

        // Liberar o eliminar los seriales previos que se hayan quitado o reemplazado
        previousLinkedSerialsSnap.docs.forEach(docSnap => {
            const data = docSnap.data();
            if (!currentSnsList.includes(data.serialNumber)) {
                if (isRegularizedSerial(data)) {
                    batch.delete(docSnap.ref);
                } else {
                    batch.update(docSnap.ref, {
                        status: 'AVAILABLE',
                        orderId: null,
                        orderInternalNumber: null,
                        clientName: null,
                        clientPhone: null,
                        dispatchedAt: null,
                        updatedAt: now
                    });
                }
            }
        });

        // Vincular los seriales existentes válidos a esta venta
        serialDocsToUpdate.forEach(item => {
            batch.update(item.ref, {
                status: 'DISPATCHED',
                orderId: currentOrderId,
                orderInternalNumber: orderInternal,
                clientName: clientName,
                clientPhone: clientPhone,
                dispatchedAt: now,
                updatedAt: now
            });
        });

        // Opción 1: Registrar los seriales de inventario antiguo sobre la marcha
        unregisteredSerials.forEach(item => {
            const newDocRef = doc(collection(db, "product_serials"));
            batch.set(newDocRef, {
                serialNumber: item.sn,
                productId: item.itemId,
                productName: item.itemName,
                sku: item.sku || '',
                color: item.itemColor || null,
                capacity: item.itemCapacity || null,
                status: 'DISPATCHED',
                supplierName: 'Inventario Inicial / Regularizado',
                source: 'REGULARIZADO_ALISTAMIENTO',
                orderId: currentOrderId,
                orderInternalNumber: orderInternal,
                clientName: clientName,
                clientPhone: clientPhone,
                dispatchedAt: now,
                createdAt: now,
                updatedAt: now
            });
        });

        // 2b. Proteccion de inventario fisico: si la orden de bodega llego con isStockDeducted === false
        // (por ejemplo, entro un pedido ML cuando el stock estaba temporalmente en 0), descontar aqui al alistar
        const isFullOrder = Boolean(orderData.isFull || orderData.isMlFull || orderData.logisticType === 'fulfillment');
        const needsLateDeduction = !isFullOrder && orderData.isStockDeducted === false && !orderData.isHistoricalPreAudit;
        const lateDeductedItems = [];
        let markStockDeductedNow = false;

        if (needsLateDeduction) {
            const unlinkedInOrder = updatedItems.filter(it => isExternalOrUnknownProduct(it.id));
            const linkedInOrder = updatedItems.filter(it => !isExternalOrUnknownProduct(it.id));

            if (unlinkedInOrder.length > 0) {
                const unlinkedNames = unlinkedInOrder.map(it => `- ${it.name || it.title || it.id} (x${it.quantity || 1})`).join('\n');
                const proceedUnlinked = window.confirm(
                    `ATENCION DE INVENTARIO:\n\nEste pedido contiene producto(s) sin SKU vinculado al catalogo:\n${unlinkedNames}\n\nNo se descontaron automaticamente del inventario. Asegurate de ajustar el stock o vincular el SKU en MercadoLibre para evitar descuadre fisico.\n\n¿Deseas continuar con el alistamiento?`
                );
                if (!proceedUnlinked) {
                    throw new Error("Alistamiento cancelado para revisar vinculacion de inventario.");
                }
            }

            if (linkedInOrder.length > 0) {
                const ordLabel = orderData.orderNumber || orderData.internalOrderNumber || currentOrderId.slice(0, 8);
                try {
                    for (const it of linkedInOrder) {
                        const qty = Math.max(1, Number(it.quantity || 1) - Number(it.returnedQty || 0));
                        await safeAdjustStock(
                            it.id,
                            -qty,
                            it.color || null,
                            it.capacity || null,
                            'VENTA_PEDIDO',
                            `Descuento pendiente al alistar pedido #${ordLabel}`,
                            'bodega'
                        );
                        lateDeductedItems.push({ ...it, qty });
                    }
                    markStockDeductedNow = true;
                } catch (lateErr) {
                    for (const doneItem of lateDeductedItems) {
                        try {
                            await safeAdjustStock(
                                doneItem.id,
                                doneItem.qty,
                                doneItem.color || null,
                                doneItem.capacity || null,
                                'AJUSTE_MANUAL',
                                `Rollback por error en descuento pendiente al alistar pedido #${ordLabel}`,
                                'bodega'
                            );
                        } catch (rbErr) { console.error("Error en rollback de descuento pendiente:", rbErr); }
                    }
                    const errText = lateErr?.message || String(lateErr);
                    throw new Error(`Esta orden no habia descontado inventario al llegar y no hay stock suficiente en bodega para descontarlo ahora (${errText}). Ajusta el stock del producto antes de alistar.`);
                }
            }
        }

        // Actualizar la orden (limpiando borrador compartido al quedar alistada)
        const orderUpdatePayload = {
            items: updatedItems,
            status: 'ALISTADO',
            alistamientoDraft: null,
            updatedAt: serverTimestamp()
        };
        if (markStockDeductedNow) {
            orderUpdatePayload.isStockDeducted = true;
            orderUpdatePayload.stockDeductedAtAlistamiento = true;
        }
        batch.update(doc(db, "orders", currentOrderId), orderUpdatePayload);

        try {
            await batch.commit();
        } catch (commitErr) {
            for (const doneItem of lateDeductedItems) {
                try {
                    await safeAdjustStock(
                        doneItem.id,
                        doneItem.qty,
                        doneItem.color || null,
                        doneItem.capacity || null,
                        'AJUSTE_MANUAL',
                        `Rollback por error guardando alistamiento de pedido #${currentOrderId}`,
                        'bodega'
                    );
                } catch (rbErr) { console.error("Error en rollback post-commit fallido:", rbErr); }
            }
            throw commitErr;
        }

        // Limpiar borrador y desconectar escucha en vivo ya que quedo persistido en la base de datos
        detachActiveOrderDraftListener();
        clearDraftSerials(currentOrderId, { syncCloud: false });
        notifyOrderPatchedLocally(currentOrderId, {
            items: updatedItems,
            status: 'ALISTADO',
            alistamientoDraft: null,
            ...(markStockDeductedNow ? { isStockDeducted: true } : {})
        });

        showActionToast(
            markStockDeductedNow
                ? "Alistamiento guardado, stock pendiente descontado y seriales vinculados."
                : "Alistamiento guardado con éxito y seriales vinculados a la venta.",
            "success"
        );
        getEl('order-modal').classList.add('hidden');
        if (onSuccess) onSuccess();
        else if (window.switchTab) window.switchTab(window.currentTab || 'ACTIONABLE');
        else if (window.renderOrdersMemory) window.renderOrdersMemory();

    } catch(e) { 
        console.error(e); 
        const msg = e?.message || (typeof e === 'string' ? e : "Error al guardar alistamiento");
        showActionToast(msg, "error");
    } finally { 
        if (btn) { btn.disabled = false; btn.innerHTML = originalText; } 
    }
}

export async function openDispatchModal() {
    if (!currentOrderId) return;
    
    if (currentOrderData?.cancellationPendingConfirm || currentOrderData?.status === 'CANCELACION_PENDIENTE') {
        showActionToast("Este pedido fue cancelado en la plataforma. Debe confirmar la retencion en bodega antes de despachar.", "warning");
        return;
    }
    
    // Obtener los datos de envio
    const address = (currentOrderData?.shippingData?.address || currentOrderData?.address || 'Retiro en Tienda / Local').toLowerCase();
    const isPickup = address.includes('recogida en local') || 
                     address.includes('retiro en local') || 
                     address.includes('retiro en tienda') || 
                     address.includes('recoger') ||
                     address.includes('retiro en tienda / local') ||
                     address.includes('retiro en local / tienda');
                     
    if (isPickup) {
        if (confirm("Seguro desea realizar la entrega?")) {
            const btn = getEl('btn-set-despachado');
            const originalText = btn ? btn.innerHTML : '';
            if (btn) {
                btn.disabled = true;
                btn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin mr-2"></i> Entregando...';
            }
            try {
                await updateDoc(doc(db, "orders", currentOrderId), { 
                    status: 'DESPACHADO', 
                    shippingCarrier: 'Retiro en Local', 
                    shippingTracking: 'Entregado en Local', 
                    shippedAt: new Date(), 
                    updatedAt: new Date() 
                });
                showActionToast("Pedido entregado y despachado con éxito", "success");
                getEl('order-modal').classList.add('hidden');
                if (window.switchTab) window.switchTab('ACTIONABLE');
            } catch(e) { 
                console.error(e); 
                showActionToast("Error al realizar la entrega: " + e.message, "error");
            } finally { 
                if (btn) {
                    btn.disabled = false;
                    btn.innerHTML = originalText;
                }
            }
        }
    } else {
        // Limpiamos los campos del modal de envío antes de mostrarlo
        const carrierEl = getEl('dispatch-carrier');
        const trackingEl = getEl('dispatch-tracking');
        if (carrierEl) carrierEl.value = "";
        if (trackingEl) trackingEl.value = "";
        getEl('dispatch-modal').classList.remove('hidden');
    }
}

export async function confirmDispatch(onSuccess) {
    const orderIdToDispatch = currentOrderId || window.currentOrderId || currentOrderData?.id;
    if (!orderIdToDispatch) {
        showActionToast("No se encontró la orden activa para despachar.", "error");
        return;
    }
    if (currentOrderData?.cancellationPendingConfirm || currentOrderData?.status === 'CANCELACION_PENDIENTE') {
        showActionToast("Accion bloqueada: El pedido fue cancelado en la plataforma. Confirme la retencion primero.", "warning");
        return;
    }
    currentOrderId = orderIdToDispatch;
    const btn = getEl('btn-confirm-dispatch');
    const carrier = getEl('dispatch-carrier')?.value?.trim();
    const tracking = getEl('dispatch-tracking')?.value?.trim();
    
    if (!carrier || !tracking) return showActionToast("Faltan datos de envío (Transportadora o Guía)", "error");
    
    if (btn) btn.disabled = true;
    try {
        await updateDoc(doc(db, "orders", orderIdToDispatch), { 
            status: 'DESPACHADO', shippingCarrier: carrier, shippingTracking: tracking, shippedAt: new Date(), updatedAt: new Date() 
        });
        showActionToast("Despachado exitosamente", "success");
        getEl('dispatch-modal').classList.add('hidden');
        getEl('order-modal').classList.add('hidden');
        if(onSuccess) onSuccess();
    } catch(e) { 
        console.error(e); 
        showActionToast("Error al despachar: " + e.message, "error");
    } finally { btn.disabled = false; }
}

// --- 3. VER RECIBO / REMISIÓN EN NUEVA PESTAÑA (SIN AUTO-PRINT Y SIN BLOQUEAR PÁGINA) ---
export async function viewReceipt(orderId) {
    try {
        let o = null;
        const targetId = orderId || currentOrderId || window.currentOrderId || currentOrderData?.id;

        // 1. Si los datos ya están en memoria (orden actualmente abierta en el modal)
        if (currentOrderData && (!targetId || targetId === currentOrderData.id || targetId === currentOrderId || String(targetId) === String(currentOrderData.internalOrderNumber))) {
            o = currentOrderData;
        }

        // 2. Si no, buscar en la caché en memoria de pedidos
        if (!o && targetId) {
            const cache = window.adminOrdersCache || [];
            const foundInCache = cache.find(item => item.id === targetId || String(item.internalOrderNumber) === String(targetId));
            if (foundInCache) {
                o = foundInCache;
            }
        }

        // 3. Si no, consultar en Firestore por Document ID directo
        if (!o && targetId) {
            try {
                const snap = await getDoc(doc(db, "orders", targetId));
                if (snap.exists()) {
                    o = { id: snap.id, ...snap.data() };
                }
            } catch(errDoc) {}
        }

        // 4. Si no se encontró por ID directo, probar búsqueda por internalOrderNumber (ej: 1045)
        if (!o && targetId) {
            const num = Number(targetId);
            if (!isNaN(num)) {
                try {
                    const qSnap = await getDocs(query(collection(db, "orders"), where("internalOrderNumber", "==", num), limit(1)));
                    if (!qSnap.empty) {
                        o = { id: qSnap.docs[0].id, ...qSnap.docs[0].data() };
                    }
                } catch(errNum) {}
            }
        }

        if (!o) {
            const msg = "Error al encontrar los datos del pedido para generar el recibo";
            if (typeof showActionToast === 'function') {
                showActionToast("" + msg, "error");
            } else {
                alert(msg);
            }
            return;
        }
        
        const dateStr = formatOrderDateStr(o);
        const remissionNumber = o.internalOrderNumber ? `#${o.internalOrderNumber}` : (o.id ? `#${o.id.slice(0, 8).toUpperCase()}` : 'S/N');
        const shortId = (o.id || orderId).slice(0, 8).toUpperCase();
        
        let address = o.shippingData?.address || o.address || 'Retiro en Local / Tienda';
        if (o.shippingData?.city) address += `, ${o.shippingData.city}`;
        if (o.shippingData?.department) address += ` - ${o.shippingData.department}`;

        const clientName = o.userName || o.buyerInfo?.name || o.shippingData?.name || 'Cliente';
        const clientPhone = o.phone || o.buyerInfo?.phone || o.shippingData?.phone || 'N/A';
        const clientDoc = o.clientDoc || o.buyerInfo?.document || o.shippingData?.clientDoc || 'N/A';

        const itemsHtml = (o.items || []).map(i => {
            let variantText = '';
            if(i.color || i.capacity) {
                variantText = `<br><span style="color:#64748b; font-size:11px;">${i.capacity ? i.capacity + ' ' : ''}${i.color ? i.color : ''}</span>`;
            }
            const unitPrice = Number(i.grossPrice) || Number(i.price) || 0;
            const itemQty = Number(i.quantity) || 1;
            const itemTotal = unitPrice * itemQty;
            
            return `
            <tr>
                <td><strong>${i.name || i.title || 'Producto'}</strong>${variantText}</td>
                <td style="text-align:center">${itemQty}</td>
                <td style="text-align:right">$${unitPrice.toLocaleString('es-CO')}</td>
                <td style="text-align:right; font-weight:bold;">$${itemTotal.toLocaleString('es-CO')}</td>
            </tr>`;
        }).join('');

        const subtotal = Number(o.grossTotal) || Number(o.subtotal) || Number(o.total) || 0;
        const shipping = Number(o.shippingCost) || 0;
        const tax4x1000 = Number(o.tax4x1000) || 0;
        const total = Number(o.total) || (subtotal + shipping + tax4x1000);

        let taxRow = tax4x1000 > 0 ? `<tr><td>Impuesto 4x1000</td><td>$${tax4x1000.toLocaleString('es-CO')}</td></tr>` : '';
        let shippingRow = shipping > 0 ? `<tr><td>Envío</td><td>$${shipping.toLocaleString('es-CO')}</td></tr>` : '<tr><td>Envío</td><td>Gratis</td></tr>';

        let notesHtml = '';
        const noteText = o.notes || o.shippingData?.notes;
        if (noteText && String(noteText).trim().length > 0) {
            notesHtml = `
            <div style="margin-bottom: 25px; background: #fffbeb; border: 1px solid #fef3c7; padding: 12px 16px; border-radius: 8px; font-size: 12px; color: #92400e;">
                <strong>Nota / Observación:</strong> ${noteText}
            </div>`;
        }

        const receiptHtml = `
            <!DOCTYPE html>
            <html lang="es">
            <head>
                <meta charset="UTF-8">
                <meta name="viewport" content="width=device-width, initial-scale=1.0">
                <title>Recibo de Venta ${remissionNumber} - PixelTech</title>
                <link rel="preconnect" href="https://fonts.googleapis.com">
                <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
                <link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800;900&display=swap" rel="stylesheet">
                <style>
                    * { box-sizing: border-box; }
                    body { font-family: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #f8fafc; margin: 0; padding: 0; font-size: 13px; color: #111827; }
                    .receipt-wrapper { max-width: 820px; margin: 25px auto 50px auto; background: #ffffff; padding: 45px 50px; border-radius: 16px; box-shadow: 0 4px 20px rgba(0,0,0,0.06); border: 1px solid #e2e8f0; }
                    
                    /* Barra superior de acciones (no imprimible) */
                    .top-action-bar {
                        position: sticky;
                        top: 0;
                        z-index: 999;
                        background: rgba(15, 23, 42, 0.95);
                        backdrop-filter: blur(8px);
                        color: #ffffff;
                        padding: 12px 24px;
                        display: flex;
                        justify-content: space-between;
                        align-items: center;
                        border-bottom: 1px solid rgba(255,255,255,0.1);
                        box-shadow: 0 4px 12px rgba(0,0,0,0.15);
                    }
                    .btn-print {
                        background: #00AEC7;
                        color: #000000;
                        border: none;
                        padding: 9px 20px;
                        border-radius: 10px;
                        font-weight: 800;
                        font-size: 12px;
                        cursor: pointer;
                        display: inline-flex;
                        align-items: center;
                        gap: 8px;
                        transition: all 0.2s;
                        letter-spacing: 0.5px;
                        text-transform: uppercase;
                    }
                    .btn-print:hover { background: #33c2d6; transform: translateY(-1px); }
                    .btn-close {
                        background: rgba(255,255,255,0.1);
                        color: #ffffff;
                        border: 1px solid rgba(255,255,255,0.2);
                        padding: 9px 16px;
                        border-radius: 10px;
                        font-weight: 700;
                        font-size: 12px;
                        cursor: pointer;
                        transition: all 0.2s;
                    }
                    .btn-close:hover { background: rgba(255,255,255,0.2); }

                    h1, h2, h3, h4 { color: #111827; margin: 0 0 5px 0; line-height: 1.2; }
                    .header { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 30px; border-bottom: 2px solid #0f172a; padding-bottom: 20px; }
                    .store-info h1 { font-size: 26px; font-weight: 900; letter-spacing: -0.5px; margin-bottom: 3px; color: #0f172a; }
                    .store-info p { margin: 2px 0; color: #64748b; font-size: 12px; font-weight: 500; }
                    .remission-info { text-align: right; }
                    .remission-info h2 { font-size: 20px; font-weight: 900; letter-spacing: 2px; color: #0f172a; }
                    .remission-info p { margin: 2px 0; font-size: 12px; color: #475569; }
                    .remission-info .remission-date strong { color: #0f172a; font-weight: 800; }
                    .badge { display: inline-block; background: #f1f5f9; padding: 4px 10px; border-radius: 6px; font-family: monospace; margin-top: 6px; font-weight: 800; font-size: 11px; color: #334155; border: 1px solid #e2e8f0; }
                    
                    .section-title { font-size: 10px; font-weight: 900; color: #94a3b8; letter-spacing: 1.5px; text-transform: uppercase; margin-bottom: 12px; border-bottom: 1px solid #e2e8f0; padding-bottom: 6px; }
                    .customer-info { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; margin-bottom: 30px; background: #f8fafc; padding: 20px 24px; border-radius: 14px; border: 1px solid #edf2f7; }
                    .customer-box p { margin: 0; font-size: 13px; font-weight: 700; color: #0f172a; }
                    .customer-box label { font-size: 9px; font-weight: 900; color: #64748b; text-transform: uppercase; display: block; margin-bottom: 3px; letter-spacing: 0.8px; }
                    
                    table { width: 100%; border-collapse: collapse; margin-bottom: 30px; }
                    th { text-align: left; background: #f8fafc; padding: 12px 14px; font-size: 10px; font-weight: 900; text-transform: uppercase; letter-spacing: 1px; color: #475569; border-bottom: 2px solid #e2e8f0; }
                    td { padding: 14px; border-bottom: 1px solid #f1f5f9; vertical-align: middle; }
                    
                    .totals-container { display: flex; justify-content: flex-end; margin-bottom: 35px; }
                    .totals-table { width: 320px; border-collapse: collapse; }
                    .totals-table td { padding: 8px 12px; border-bottom: 1px solid #f1f5f9; }
                    .totals-table tr:last-child td { border-bottom: none; font-size: 17px; font-weight: 900; border-top: 2px solid #0f172a; padding-top: 12px; color: #0f172a; }
                    .totals-table td:last-child { text-align: right; font-weight: 800; color: #0f172a; }
                    .totals-table td:first-child { text-align: left; color: #64748b; font-weight: 700; }
                    
                    .footer { margin-top: 40px; text-align: center; color: #64748b; font-size: 11px; border-top: 1px solid #e2e8f0; padding-top: 22px; line-height: 1.6; }
                    .footer strong { color: #0f172a; font-size: 12px; }

                    @media print {
                        .no-print { display: none !important; }
                        body { background: #ffffff !important; padding: 0 !important; font-size: 12px; }
                        .receipt-wrapper { max-width: 100% !important; margin: 0 !important; padding: 0 !important; border: none !important; box-shadow: none !important; border-radius: 0 !important; }
                        table { page-break-inside: auto; }
                        tr { page-break-inside: avoid; page-break-after: auto; }
                    }
                </style>
            </head>
            <body>
                <div class="top-action-bar no-print">
                    <div style="display: flex; align-items: center; gap: 10px; font-weight: 700; font-size: 13px;">
                        <span style="width: 10px; height: 10px; border-radius: 50%; background: #10B981; display: inline-block;"></span>
                        Recibo de Venta / Remisión ${remissionNumber}
                    </div>
                    <div style="display: flex; gap: 10px;">
                        <button onclick="window.print()" class="btn-print" title="Imprimir o Guardar como PDF">
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9V2h12v7M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><path d="M6 14h12v8H6z"/></svg>
                            Imprimir / PDF
                        </button>
                        <button onclick="window.close()" class="btn-close">
                            X Cerrar
                        </button>
                    </div>
                </div>

                <div class="receipt-wrapper">
                    <div class="header">
                        <div class="store-info">
                            <h1>PIXELTECH</h1>
                            <p>Lo mejor en tecnologia</p>
                            <p>Bogotá, Colombia</p>
                        </div>
                        <div class="remission-info">
                            <h2>RECIBO / REMISIÓN</h2>
                            <span class="consecutivo">${remissionNumber}</span>
                            <p class="remission-date"><strong>Fecha:</strong> ${dateStr}</p>
                            <div class="badge">Pedido: ${shortId}</div>
                        </div>
                    </div>

                    <div class="section-title">Información del Comprador y Envío</div>
                    <div class="customer-info">
                        <div class="customer-box"><label>Cliente</label><p>${clientName}</p></div>
                        <div class="customer-box"><label>Teléfono</label><p>${clientPhone}</p></div>
                        <div class="customer-box"><label>Identificación</label><p>${clientDoc}</p></div>
                        <div class="customer-box"><label>Dirección de Entrega</label><p>${address}</p></div>
                    </div>

                    ${notesHtml}

                    <table>
                        <thead>
                            <tr>
                                <th>Descripción del Producto</th>
                                <th style="text-align:center">Cant</th>
                                <th style="text-align:right">Precio Unitario</th>
                                <th style="text-align:right">Total</th>
                            </tr>
                        </thead>
                        <tbody>${itemsHtml}</tbody>
                    </table>

                    <div class="totals-container">
                        <table class="totals-table">
                            <tr><td>Subtotal</td><td>$${subtotal.toLocaleString('es-CO')}</td></tr>
                            ${shippingRow}
                            ${taxRow}
                            <tr><td>TOTAL</td><td>$${total.toLocaleString('es-CO')}</td></tr>
                        </table>
                    </div>

                    <div class="footer">
                        Este documento es una remisión comercial de entrega de mercancía y soporte de garantía oficial.<br>
                        <strong>Para solicitud de factura electrónica con código CUFE o soporte técnico, contáctanos al WhatsApp 300 904 6450.</strong>
                    </div>
                </div>
            </body>
            </html>
        `;

        const blob = new Blob([receiptHtml], { type: 'text/html;charset=utf-8' });
        const blobUrl = URL.createObjectURL(blob);
        const newTab = window.open(blobUrl, '_blank');
        if (newTab) {
            try {
                newTab.opener = null;
            } catch(e) {}
        }
        setTimeout(() => URL.revokeObjectURL(blobUrl), 120000);
    } catch(e) {
        console.error("Error al abrir recibo:", e);
        if (typeof showActionToast === 'function') {
            showActionToast("Error al abrir el recibo: " + e.message, "error");
        } else {
            alert("Error al abrir el recibo: " + e.message);
        }
    }
}
export const printRemission = viewReceipt;

// --- 4. SOLICITAR FACTURA ---
export async function requestInvoice(orderId) {
    if(!confirm("¿Marcar este pedido para Facturación Electrónica?")) return;
    try {
        await updateDoc(doc(db, "orders", orderId), { requiresInvoice: true, billingStatus: 'PENDING', updatedAt: new Date() });
        alert("Solicitud enviada al Módulo de Facturación.");
        location.reload();
    } catch (e) { alert("Error al actualizar: " + e.message); }
}

// --- 5. EXPORTAR AL WINDOW ---
window.viewOrderDetail = viewOrderDetail;
window.viewReceipt = viewReceipt;
window.printRemission = viewReceipt;
window.requestInvoice = requestInvoice;
window.saveAlistamiento = saveAlistamiento; 
window.openDispatchModal = openDispatchModal;
window.confirmDispatch = confirmDispatch;
window.closeOrderModal = closeOrderModal;
window.getDraftSerials = getDraftSerials;
window.getDraftSerialsInfo = getDraftSerialsInfo;
window.hasDraftSerials = hasDraftSerials;
window.saveDraftSerials = saveDraftSerials;
window.clearDraftSerials = clearDraftSerials;
window.discardDraftSerials = discardDraftSerials;

// --- 6. REGISTRAR PAGO MANUAL ---
export async function openPaymentModal(orderId, amountDue) {
    const modal = getEl('payment-modal');
    getEl('pay-modal-order-id').textContent = `Orden #${orderId.slice(0,8).toUpperCase()}`;
    getEl('pay-target-id').value = orderId;
    getEl('pay-amount').value = `$${Number(amountDue).toLocaleString('es-CO')}`;
    getEl('pay-amount').dataset.max = amountDue;
    
    try {
        const selectAcc = getEl('pay-account-select');
        if (selectAcc.options.length <= 1) { 
            selectAcc.innerHTML = '<option value="">Cargando...</option>';
            const accounts = await loadAccountsCached();
            let ops = '<option value="">Seleccione Cuenta...</option>';
            accounts.forEach(acc => ops += `<option value="${acc.id}">${acc.name} (${acc.type})</option>`);
            selectAcc.innerHTML = ops;
        }
    } catch (e) {}

    modal.classList.remove('hidden');
    getEl('pay-amount').oninput = (e) => {
        let val = e.target.value.replace(/\D/g, "");
        e.target.value = val ? "$" + parseInt(val, 10).toLocaleString('es-CO') : "";
    };
}

// =============================================================================
// LÓGICA DEVOLUCIONES
// =============================================================================
async function openRefundModal(orderInput) {
    if (!orderInput) return;

    let o = orderInput;
    if (typeof orderInput === 'string') {
        if (currentOrderData && currentOrderData.id === orderInput) o = currentOrderData; 
        else {
            const snap = await getDoc(doc(db, "orders", orderInput)); 
            if (!snap.exists()) return;
            o = { id: snap.id, ...snap.data() };
            currentOrderData = o; 
        }
    }

    const modal = getEl('refund-modal');
    getEl('refund-modal-order-id').textContent = `Orden #${o.id.slice(0,8).toUpperCase()}`;
    getEl('refund-target-id').value = o.id;
    getEl('refund-amount').value = "$ 0";
    getEl('refund-items-container').innerHTML = '<div class="text-center py-4"><i class="fa-solid fa-circle-notch fa-spin text-gray-300"></i></div>';
    
    try {
        const totalPaid = o.total || 0;
        const alreadyRefunded = o.refundedAmount || 0;
        const moneyAvailable = totalPaid - alreadyRefunded;
        const isPaid = (o.paymentStatus === 'PAID') || (o.status === 'PAGADO') || ((o.amountPaid || 0) >= totalPaid);
        
        getEl('refund-was-paid').value = isPaid ? "true" : "false";

        if (isPaid) {
            getEl('refund-financial-section').classList.remove('hidden');
            getEl('refund-no-payment-msg').classList.add('hidden');
            
            const existingInfo = getEl('refund-financial-section').querySelector('.info-badge');
            if(existingInfo) existingInfo.remove();
            
            const infoDiv = document.createElement('div');
            infoDiv.className = "info-badge mb-4 p-3 bg-blue-50 rounded-xl border border-blue-100 text-[10px] text-blue-800 flex justify-between";
            infoDiv.innerHTML = `<span><strong>Total:</strong> $${totalPaid.toLocaleString()}</span><span><strong>Devuelto:</strong> $${alreadyRefunded.toLocaleString()}</span><span class="font-black text-brand-cyan"><strong>Disponible:</strong> $${moneyAvailable.toLocaleString()}</span>`;
            getEl('refund-financial-section').prepend(infoDiv);

            const selectAcc = getEl('refund-account-select');
            if (selectAcc.options.length <= 1) {
                const accounts = await loadAccountsCached();
                let html = '<option value="">Seleccione Cuenta de Origen...</option>';
                accounts.forEach(acc => html += `<option value="${acc.id}">${acc.name} (Saldo: $${(acc.balance || 0).toLocaleString()})</option>`);
                selectAcc.innerHTML = html;
            }
        } else {
            getEl('refund-financial-section').classList.add('hidden');
            getEl('refund-no-payment-msg').classList.remove('hidden');
        }

        const items = o.items || [];
        getEl('refund-items-container').innerHTML = "";
        let hasItemsToReturn = false;

        // Sincronizar seriales vinculados a esta orden desde product_serials si hiciera falta
        try {
            const linkedSerialsSnap = await getDocs(query(collection(db, "product_serials"), where("orderId", "==", o.id)));
            if (!linkedSerialsSnap.empty) {
                const serialsByProd = {};
                linkedSerialsSnap.forEach(d => {
                    const data = d.data();
                    if (data.status === 'DISPATCHED') {
                        if (!serialsByProd[data.productId]) serialsByProd[data.productId] = [];
                        serialsByProd[data.productId].push(data.serialNumber);
                    }
                });
                items.forEach(item => {
                    if ((!item.sns || item.sns.length === 0) && serialsByProd[item.id]) {
                        item.sns = serialsByProd[item.id];
                    }
                });
            }
        } catch(err) {
            console.warn("No se pudieron precargar seriales vinculados a la orden:", err);
        }

        items.forEach((item, index) => {
            const img = item.mainImage || item.image || '/img/placeholder-tech.webp';
            const originalQty = item.quantity || 0;
            const alreadyReturnedQty = item.returnedQty || 0; 
            const availableQty = originalQty - alreadyReturnedQty;

            if (availableQty <= 0) return; 
            hasItemsToReturn = true;

            const itemSns = Array.isArray(item.sns) ? item.sns : [];
            const returnedSns = Array.isArray(item.returnedSns) ? item.returnedSns : [];
            const activeSns = itemSns.filter(sn => sn && !isNoSerial(sn) && !returnedSns.includes(sn));
            const hasSerials = activeSns.length > 0;
            
            let serialsHtml = '';
            if (hasSerials) {
                serialsHtml = `
                    <div class="refund-serials-box mt-3 pt-2.5 border-t border-gray-100 hidden">
                        <div class="flex items-center justify-between mb-1.5 px-0.5">
                            <span class="text-[9px] font-black uppercase text-gray-500 tracking-wider flex items-center gap-1.5">
                                <i class="fa-solid fa-barcode text-brand-cyan text-[10px]"></i> Seriales que regresan a bodega:
                            </span>
                            <span class="text-[8px] font-black uppercase tracking-wider px-2 py-0.5 rounded bg-cyan-50 text-brand-cyan border border-cyan-100 serials-counter">
                                ${availableQty} selec.
                            </span>
                        </div>
                        <div class="flex flex-wrap gap-1.5 serials-chips-container">
                            ${activeSns.map((sn, sIdx) => `
                                <label class="refund-sn-chip inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-xs font-mono font-black cursor-pointer transition-all select-none bg-slate-100 border-gray-200 text-gray-700 hover:bg-slate-200" title="Serial ${sn}">
                                    <input type="checkbox" class="refund-sn-check accent-brand-cyan w-3.5 h-3.5 rounded cursor-pointer" data-item-index="${index}" value="${sn}" ${sIdx < availableQty ? 'checked' : ''}>
                                    <span>${sn}</span>
                                </label>
                            `).join('')}
                        </div>
                    </div>
                `;
            }

            const div = document.createElement('div');
            div.className = "refund-item-row p-3.5 border border-gray-100 rounded-2xl hover:bg-slate-50/70 transition bg-white shadow-2xs";
            div.innerHTML = `
                <div class="flex items-center gap-3">
                    <div class="flex items-center h-full">
                        <input type="checkbox" class="refund-check w-5 h-5 text-red-500 rounded border-gray-300 focus:ring-red-500 cursor-pointer" data-index="${index}">
                    </div>
                    <img src="${img}" class="w-11 h-11 rounded-xl object-contain bg-slate-50 border border-gray-200 p-1 shrink-0">
                    <div class="flex-grow min-w-0">
                        <p class="text-xs font-black text-brand-black uppercase truncate">${item.name}</p>
                        <div class="flex items-center gap-2 mt-0.5">
                            <p class="text-[10px] text-gray-400 font-bold">$${(item.price || 0).toLocaleString('es-CO')} c/u</p>
                            ${item.color ? `<span class="text-[8px] font-black uppercase px-1.5 py-0.2 rounded bg-gray-100 text-gray-600">${item.color}</span>` : ''}
                            ${item.capacity ? `<span class="text-[8px] font-black uppercase px-1.5 py-0.2 rounded bg-cyan-50 text-brand-cyan">${item.capacity}</span>` : ''}
                            ${alreadyReturnedQty > 0 ? `<span class="text-[8px] font-bold text-orange-600 bg-orange-50 px-1.5 py-0.5 rounded border border-orange-200">Devueltos: ${alreadyReturnedQty}</span>` : ''}
                        </div>
                    </div>
                    <div class="flex items-center gap-2 shrink-0">
                        <span class="text-[9px] font-black text-gray-400 uppercase tracking-wider">Cant.</span>
                        <input type="number" min="1" max="${availableQty}" value="${availableQty}" class="refund-qty w-12 p-2 text-center text-xs font-black border border-gray-200 rounded-xl outline-none focus:border-red-500 disabled:opacity-50 disabled:bg-slate-50 transition" disabled>
                    </div>
                </div>
                ${serialsHtml}
            `;
            getEl('refund-items-container').appendChild(div);

            const checkbox = div.querySelector('.refund-check');
            const qtyInput = div.querySelector('.refund-qty');
            const serialsBox = div.querySelector('.refund-serials-box');
            const snChecks = div.querySelectorAll('.refund-sn-check');
            const counterLabel = div.querySelector('.serials-counter');

            const updateChipStyles = () => {
                let checkedCount = 0;
                snChecks.forEach(ch => {
                    const label = ch.closest('label');
                    if (ch.checked) {
                        checkedCount++;
                        if (label) {
                            label.className = "refund-sn-chip inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-xs font-mono font-black cursor-pointer transition-all select-none bg-cyan-50 text-brand-cyan border-cyan-300 shadow-2xs";
                        }
                    } else {
                        if (label) {
                            label.className = "refund-sn-chip inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-xs font-mono font-black cursor-pointer transition-all select-none bg-slate-100 border-gray-200 text-gray-500 hover:bg-slate-200 opacity-60";
                        }
                    }
                });
                if (counterLabel) {
                    counterLabel.textContent = `${checkedCount} selec.`;
                }
            };

            const syncChipsWithQty = (targetQty) => {
                let count = 0;
                snChecks.forEach(ch => {
                    if (count < targetQty) {
                        ch.checked = true;
                        count++;
                    } else {
                        ch.checked = false;
                    }
                });
                updateChipStyles();
            };

            checkbox.addEventListener('change', () => {
                qtyInput.disabled = !checkbox.checked;
                div.classList.toggle('border-red-200', checkbox.checked);
                div.classList.toggle('bg-red-50/20', checkbox.checked);
                
                if (serialsBox) {
                    serialsBox.classList.toggle('hidden', !checkbox.checked);
                    if (checkbox.checked) {
                        syncChipsWithQty(parseInt(qtyInput.value) || 1);
                    }
                }

                if (isPaid) recalcRefundTotal(items);
            });

            qtyInput.addEventListener('input', () => {
                let val = parseInt(qtyInput.value) || 1;
                if (val > availableQty) { val = availableQty; qtyInput.value = val; }
                if (val < 1) { val = 1; qtyInput.value = 1; }
                if (hasSerials) syncChipsWithQty(val);
                if (isPaid) recalcRefundTotal(items);
            });

            snChecks.forEach(ch => {
                ch.addEventListener('change', () => {
                    const checkedTotal = div.querySelectorAll('.refund-sn-check:checked').length;
                    if (checkedTotal > 0) {
                        qtyInput.value = checkedTotal;
                    } else {
                        ch.checked = true;
                        qtyInput.value = 1;
                    }
                    updateChipStyles();
                    if (isPaid) recalcRefundTotal(items);
                });
            });
        });

        if (!hasItemsToReturn) {
            getEl('refund-items-container').innerHTML = '<div class="text-center p-4 bg-green-50 rounded-xl text-green-700 text-xs font-bold border border-green-100"><i class="fa-solid fa-check-circle"></i> Todos los productos de esta orden ya han sido devueltos.</div>';
        }
    } catch (e) { console.error(e); }
    modal.classList.remove('hidden');
}

function recalcRefundTotal(items) {
    let total = 0;
    document.querySelectorAll('.refund-item-row').forEach(row => {
        const checkbox = row.querySelector('.refund-check');
        if (checkbox.checked) {
            const index = checkbox.dataset.index;
            const qty = parseInt(row.querySelector('.refund-qty').value) || 0;
            const price = items[index].price || 0;
            total += (price * qty);
        }
    });
    getEl('refund-amount').value = `$ ${total.toLocaleString('es-CO')}`;
}

const refundForm = getEl('refund-form');
if (refundForm) {
    refundForm.onsubmit = async (e) => {
        e.preventDefault();
        const btn = refundForm.querySelector('button[type="submit"]');
        const originalText = btn.innerHTML;
        btn.disabled = true; btn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin"></i> Procesando...';

        const orderId = getEl('refund-target-id').value;
        const wasPaid = getEl('refund-was-paid').value === "true";
        const reason = getEl('refund-reason').value || "Devolución Cliente";
        
        let accountId = null;
        let amount = 0;

        if (wasPaid) {
            accountId = getEl('refund-account-select').value;
            const amountStr = getEl('refund-amount').value.replace(/[^0-9]/g, "");
            amount = parseInt(amountStr) || 0;
            if (!accountId && amount > 0) { alert("Selecciona una cuenta de origen."); btn.disabled = false; btn.innerHTML = originalText; return; }
        }

        try {
            let itemsToRestoreStock = [];
            let serialsToRelease = [];
            let finalOrderStatus = '';

            await runTransaction(db, async (t) => {
                // Reiniciar acumuladores en cada intento para evitar duplicados ante reintentos de transaccion
                itemsToRestoreStock = [];
                serialsToRelease = [];

                const orderRef = doc(db, "orders", orderId);
                const orderDoc = await t.get(orderRef);
                if(!orderDoc.exists()) throw "Orden no encontrada";
                
                const oData = orderDoc.data();
                if (oData.status === 'CANCELADO' || oData.status === 'DEVUELTO') {
                    throw `No se puede procesar una devolución sobre una orden en estado ${oData.status}.`;
                }
                
                if (wasPaid && amount > 0) {
                    const currentRefunded = oData.refundedAmount || 0;
                    const maxRefundable = (oData.total || 0) - currentRefunded;
                    if (amount > maxRefundable) throw `El monto excede el saldo disponible ($${maxRefundable.toLocaleString()}).`;
                }

                const originalItems = oData.items || [];
                const updatedItems = JSON.parse(JSON.stringify(originalItems)); 
                const isFullOrder = Boolean(oData.isFull || oData.isMlFull || oData.logisticType === 'fulfillment');
                const canRestoreOrderStock = (oData.isStockDeducted === true || (oData.source === 'MANUAL' && oData.isStockDeducted !== false)) && !oData.isHistoricalPreAudit;
                
                let totalOriginalQty = 0;
                let totalReturnedQtySoFar = 0;

                const checkedRows = Array.from(document.querySelectorAll('.refund-item-row'));
                for (const row of checkedRows) {
                    const check = row.querySelector('.refund-check');
                    if (check && check.checked) {
                        const idx = parseInt(check.dataset.index);
                        const qtyToReturn = parseInt(row.querySelector('.refund-qty').value);
                        
                        if (qtyToReturn > 0 && updatedItems[idx]) {
                            const alreadyReturned = Number(updatedItems[idx].returnedQty) || 0;
                            const maxReturnable = Math.max(0, (Number(updatedItems[idx].quantity) || 0) - alreadyReturned);
                            if (qtyToReturn > maxReturnable) {
                                throw `La cantidad a devolver de "${updatedItems[idx].name}" (${qtyToReturn}) excede las unidades disponibles para devolución (${maxReturnable}).`;
                            }
                            updatedItems[idx].returnedQty = alreadyReturned + qtyToReturn;
                            if (canRestoreOrderStock && updatedItems[idx].stockDeducted !== false && !isFullOrder) {
                                itemsToRestoreStock.push({
                                    id: updatedItems[idx].id,
                                    qty: qtyToReturn,
                                    color: updatedItems[idx].color,
                                    capacity: updatedItems[idx].capacity,
                                    branch: updatedItems[idx].linkedBranch || 'bodega'
                                });
                            }

                            // Recoger seriales seleccionados para liberar en esta fila
                            const checkedSnInputs = row.querySelectorAll('.refund-sn-check:checked');
                            const rowReturnedSns = Array.from(checkedSnInputs).map(i => i.value.trim()).filter(Boolean);

                            if (rowReturnedSns.length > 0) {
                                updatedItems[idx].returnedSns = [
                                    ...(updatedItems[idx].returnedSns || []),
                                    ...rowReturnedSns
                                ];
                                serialsToRelease.push(...rowReturnedSns);
                            } else if (updatedItems[idx].sns && Array.isArray(updatedItems[idx].sns)) {
                                // Fallback por si la UI no tenía chips pero el ítem tiene sns:
                                const prevRet = updatedItems[idx].returnedSns || [];
                                const avail = updatedItems[idx].sns.filter(s => !isNoSerial(s) && !prevRet.includes(s));
                                const autoSns = avail.slice(0, qtyToReturn);
                                if (autoSns.length > 0) {
                                    updatedItems[idx].returnedSns = [...prevRet, ...autoSns];
                                    serialsToRelease.push(...autoSns);
                                }
                            }
                        }
                    }
                }

                updatedItems.forEach(i => {
                    totalOriginalQty += (i.quantity || 0);
                    totalReturnedQtySoFar += (i.returnedQty || 0);
                });

                let newStatus = oData.status;
                if (totalReturnedQtySoFar > 0) {
                    newStatus = (totalReturnedQtySoFar >= totalOriginalQty) ? 'DEVUELTO' : 'DEVOLUCION_PARCIAL';
                }
                finalOrderStatus = newStatus;

                if (wasPaid && amount > 0) {
                    const accRef = doc(db, "accounts", accountId);
                    const accDoc = await t.get(accRef);
                    if (!accDoc.exists()) throw "Cuenta no existe";
                    const currentBalance = accDoc.data().balance || 0;
                    if (currentBalance < amount) throw "Saldo insuficiente en cuenta";

                    t.update(accRef, { balance: currentBalance - amount });

                    const expenseRef = doc(collection(db, "expenses"));
                    t.set(expenseRef, { amount: amount, category: "Devoluciones", description: `Reembolso ${newStatus === 'DEVUELTO' ? 'Total' : 'Parcial'} Orden #${orderId.slice(0,8)}`, paymentMethod: accDoc.data().name, supplierName: oData.userName || "Cliente", date: serverTimestamp(), createdAt: serverTimestamp(), type: 'EXPENSE', orderId: orderId, isRefund: true });
                }

                const orderRefundUpdate = {
                    items: updatedItems,
                    status: newStatus,
                    refundedAmount: (oData.refundedAmount || 0) + amount,
                    hasRefunds: true,
                    lastRefundDate: serverTimestamp(),
                    refundReason: reason,
                    updatedAt: serverTimestamp()
                };
                if (newStatus === 'DEVUELTO') {
                    orderRefundUpdate.isStockDeducted = false;
                }
                t.update(orderRef, orderRefundUpdate);
            });

            if (itemsToRestoreStock.length > 0) {
                for (const item of itemsToRestoreStock) {
                    await safeAdjustStock(item.id, item.qty, item.color, item.capacity, 'DEVOLUCION_CANCELACION', `Devolución de stock por reembolso en pedido #${orderId.slice(0, 8)}`, item.branch);
                }
            }

            // Liberar seriales legítimos a AVAILABLE o eliminar regularizados en devolución
            let countUpdated = 0;
            let countDeleted = 0;

            if (serialsToRelease.length > 0) {
                try {
                    const chunks = [];
                    for (let i = 0; i < serialsToRelease.length; i += 30) {
                        chunks.push(serialsToRelease.slice(i, i + 30));
                    }
                    const batchSerials = writeBatch(db);

                    for (const chunk of chunks) {
                        const q = query(
                            collection(db, "product_serials"),
                            where("serialNumber", "in", chunk)
                        );
                        const snap = await getDocs(q);
                        snap.forEach(docSnap => {
                            const data = docSnap.data();
                            if (data.orderId === orderId || !data.orderId || data.status === 'DISPATCHED') {
                                if (isRegularizedSerial(data)) {
                                    // Regularizado en alistamiento: se elimina para evitar asignarlo al producto equivocado
                                    batchSerials.delete(docSnap.ref);
                                    countDeleted++;
                                } else {
                                    // Compra legítima: vuelve a disponible
                                    batchSerials.update(docSnap.ref, {
                                        status: 'AVAILABLE',
                                        orderId: null,
                                        orderInternalNumber: null,
                                        clientName: null,
                                        clientPhone: null,
                                        dispatchedAt: null,
                                        returnedAt: serverTimestamp(),
                                        updatedAt: serverTimestamp()
                                    });
                                    countUpdated++;
                                }
                            }
                        });
                    }

                    if (countUpdated > 0 || countDeleted > 0) {
                        await batchSerials.commit();
                        console.log(`[Devolución] Seriales procesados: ${countUpdated} liberados a AVAILABLE, ${countDeleted} regularizados eliminados.`);
                    }
                } catch (errSerials) {
                    console.error("Error liberando/eliminando seriales en devolución:", errSerials);
                }
            }

            // Si la orden quedó completamente DEVUELTA, liberar cualquier serial residual vinculado o eliminar si fue regularizado
            if (finalOrderStatus === 'DEVUELTO') {
                try {
                    const remainingLinkedSnap = await getDocs(query(collection(db, "product_serials"), where("orderId", "==", orderId)));
                    if (!remainingLinkedSnap.empty) {
                        const b = writeBatch(db);
                        remainingLinkedSnap.forEach(d => {
                            const data = d.data();
                            if (isRegularizedSerial(data)) {
                                b.delete(d.ref);
                                countDeleted++;
                            } else {
                                b.update(d.ref, {
                                    status: 'AVAILABLE',
                                    orderId: null,
                                    orderInternalNumber: null,
                                    clientName: null,
                                    clientPhone: null,
                                    dispatchedAt: null,
                                    returnedAt: serverTimestamp(),
                                    updatedAt: serverTimestamp()
                                });
                                countUpdated++;
                            }
                        });
                        await b.commit();
                    }
                } catch(e) {
                    console.warn("Error en cleanup de seriales para devolución completa:", e);
                }
            }

            let serialMsg = '';
            if (countUpdated > 0 || countDeleted > 0) {
                const parts = [];
                if (countUpdated > 0) parts.push(`${countUpdated} liberado(s) a disponible`);
                if (countDeleted > 0) parts.push(`${countDeleted} regularizado(s) eliminado(s)`);
                serialMsg = `\nSeriales: ${parts.join(', ')}.`;
            }
            alert(`Devolución procesada correctamente.${serialMsg}`);
            currentOrderData = null; accountsCache = null;
            getEl('refund-modal').classList.add('hidden'); 
            getEl('order-modal').classList.add('hidden');

            if (window.switchTab) window.switchTab(window.currentTab || 'ALL');
            else if (window.renderOrdersMemory) window.renderOrdersMemory();

        } catch (e) { alert("Error: " + (e.message || e)); } finally { btn.disabled = false; btn.innerHTML = originalText; }
    };
}

const payForm = document.getElementById('payment-form');
if (payForm) {
    payForm.onsubmit = async (e) => {
        e.preventDefault();
        const btn = payForm.querySelector('button');
        const originalText = btn.innerHTML;
        btn.disabled = true; btn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin"></i> Procesando...';

        const orderId = document.getElementById('pay-target-id').value;
        const accId = document.getElementById('pay-account-select').value;
        const amount = parseInt(document.getElementById('pay-amount').value.replace(/\D/g, ""), 10);
        const maxAmount = parseInt(document.getElementById('pay-amount').dataset.max || 0);

        if (!accId || amount <= 0) { alert("Verifica la cuenta y el monto."); btn.disabled = false; btn.innerHTML = originalText; return; }
        if (amount > maxAmount) { alert(`El monto excede el saldo pendiente ($${maxAmount.toLocaleString()}).`); btn.disabled = false; btn.innerHTML = originalText; return; }

        try {
            await runTransaction(db, async (t) => {
                const orderRef = doc(db, "orders", orderId);
                const orderDoc = await t.get(orderRef);
                if (!orderDoc.exists()) throw "La orden no existe.";
                const oData = orderDoc.data();

                if (oData.status === 'CANCELADO') {
                    throw "No se puede registrar un pago sobre una orden cancelada.";
                }

                const currentPending = (oData.total || 0) - (oData.amountPaid || 0) - (oData.refundedAmount || 0);
                if (amount > currentPending) throw `El monto excede el saldo real pendiente ($${currentPending.toLocaleString()}).`;

                const accRef = doc(db, "accounts", accId);
                const accDoc = await t.get(accRef);
                if (!accDoc.exists()) throw "La cuenta no existe.";

                t.update(accRef, { balance: (accDoc.data().balance || 0) + amount });

                const expenseRef = doc(collection(db, "expenses"));
                t.set(expenseRef, { amount: amount, category: "Ingreso Ventas Manual", description: `Cobro Orden #${orderId.slice(0,8)}`, paymentMethod: accDoc.data().name, supplierName: oData.userName || "Cliente", date: serverTimestamp(), createdAt: serverTimestamp(), type: 'INCOME', orderId: orderId });

                const newAmountPaid = (oData.amountPaid || 0) + amount;
                const isFullyPaid = newAmountPaid >= ((oData.total || 0) - (oData.refundedAmount || 0));
                
                let nextStatus = oData.status; 
                if (isFullyPaid && ['PENDIENTE', 'PENDIENTE_PAGO'].includes(oData.status)) nextStatus = 'PAGADO';

                t.update(orderRef, { status: nextStatus, paymentStatus: isFullyPaid ? 'PAID' : 'PARTIAL', amountPaid: newAmountPaid, paymentMethod: oData.paymentMethod || 'MANUAL', paymentAccountId: accId, paymentDate: serverTimestamp(), updatedAt: serverTimestamp() });
            });

            alert("Pago registrado exitosamente.");
            document.getElementById('payment-modal').classList.add('hidden');
            currentOrderData = null; accountsCache = null;

        } catch (error) { alert("Error: " + (error.message || error)); } finally { btn.disabled = false; btn.innerHTML = originalText; }
    };
}

// --- 6. GENERAR RÓTULOS DE ENVÍO ---
export function generateLabels(ordersArray) {
    const w = window.open('', '_blank', 'width=900,height=800');
    
    const chunkArray = (arr, size) => {
        const chunks = [];
        for (let i = 0; i < arr.length; i += size) {
            chunks.push(arr.slice(i, i + size));
        }
        return chunks;
    };

    const pagesOfOrders = chunkArray(ordersArray, 4);

    const allPagesHtml = pagesOfOrders.map(pageGroup => {
        const labelsHtml = pageGroup.map(o => {
            const clientName = o.shippingData?.name || o.buyerInfo?.name || o.userName || '';
            const clientDoc = o.shippingData?.clientDoc || o.clientDoc || o.buyerInfo?.document || '';
            const clientPhone = o.shippingData?.phone || o.phone || o.buyerInfo?.phone || '';
            
            let address = o.shippingData?.address || o.address || '';
            let city = o.shippingData?.city || o.city || '';
            let dept = o.shippingData?.department || '';

            return `
            <div class="label-box">
                <div class="header-logo">
                    <img src="${PIXELTECH_LOGO_DATA_URI}" alt="PixelTech">
                </div>
                <div class="company-info">
                    <div>
                        PIXEL TECH COL SAS<br>
                        NIT: 901.561.037-7<br>
                        CL. 31 #13A-51 OFICINA 223<br>
                        PIXELTECHSAS@GMAIL.COM
                    </div>
                    <div style="text-align: right;">
                        (PIXELTECH.COL)<br>
                        TEL: 300 904 6450<br>
                        BOGOTÁ
                    </div>
                </div>
                
                <h3 class="dest-title">DESTINATARIO</h3>
                
                <div class="dest-info">
                    <div class="info-line">
                        <strong>NOMBRE:</strong> <span>${clientName.toUpperCase()}</span>
                    </div>
                    
                    <div class="info-row">
                        <div class="info-line" style="width: 55%;">
                            <strong>CC/NIT:</strong> <span>${clientDoc}</span>
                        </div>
                        <div class="info-line" style="width: 45%;">
                            <strong>TEL:</strong> <span>${clientPhone}</span>
                        </div>
                    </div>
                    
                    <div class="info-line">
                        <strong>DIRECCIÓN:</strong> <span>${address.toUpperCase()}</span>
                    </div>
                    
                    <div class="info-line">
                        <strong>CIUDAD:</strong> <span>${city.toUpperCase()} ${dept ? '- ' + dept.toUpperCase() : ''}</span>
                    </div>
                </div>
            </div>
            `;
        }).join('');

        return `<div class="print-page">${labelsHtml}</div>`;
        
    }).join(''); 

    w.document.write(`
        <!DOCTYPE html>
        <html lang="es">
        <head>
            <meta charset="UTF-8">
            <title>Impresión de Rótulos</title>
            <style>
                @page {
                    size: letter;
                    margin: 8mm; 
                }
                
                body { 
                    font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; 
                    margin: 0; 
                    padding: 0; 
                    background: white; 
                }
                
                .print-page {
                    display: grid;
                    grid-template-columns: repeat(2, 1fr); 
                    grid-template-rows: repeat(2, 1fr);    
                    gap: 8mm; 
                    width: 100%;
                    height: 255mm; 
                    box-sizing: border-box;
                    page-break-after: always; 
                }

                .print-page:last-child {
                    page-break-after: auto; 
                }
                
                .label-box { 
                    border: 3px solid #111827; 
                    border-radius: 16px; 
                    padding: 25px; 
                    box-sizing: border-box; 
                    color: #111827;
                    display: flex;
                    flex-direction: column;
                    justify-content: flex-start; 
                    overflow: hidden; 
                }
                
                .header-logo { text-align: center; margin-bottom: 25px; }
                .header-logo img { height: 60px; object-fit: contain; }
                
                .company-info { 
                    display: flex; 
                    justify-content: space-between; 
                    font-size: 11px; 
                    font-weight: 900; 
                    margin-bottom: 35px; 
                    line-height: 1.5;
                }
                
                .dest-title { 
                    font-size: 18px; 
                    font-weight: 900; 
                    margin: 0 0 15px 0; 
                }
                
                .dest-info { font-size: 14px; line-height: 1.6; }
                
                /* CORRECCIÓN DE CORTES (TEXTO MULTILÍNEA) */
                .info-line { 
                    margin-bottom: 12px; 
                    border-bottom: 2px solid #111827; 
                    display: flex; 
                    align-items: flex-start; /* Cambiado a flex-start para que el título no se baje */
                    padding-bottom: 3px;
                }
                .info-line strong { 
                    font-weight: 900; 
                    margin-right: 8px; 
                    font-size: 13px; 
                    white-space: nowrap; /* El título "DIRECCIÓN:" nunca se rompe */
                    margin-top: 2px;
                }
                .info-line span { 
                    flex-grow: 1; 
                    font-weight: 700; 
                    font-size: 13px; 
                    text-align: left; 
                    white-space: normal; /* Permite múltiples líneas */
                    word-break: break-word; /* Rompe la palabra si es exageradamente larga */
                    line-height: 1.2;
                }
                .info-row { display: flex; gap: 15px; }
            </style>
        </head>
        <body>
            ${allPagesHtml}
            <script>
                function triggerPrint() {
                    if (document.fonts && document.fonts.ready) {
                        document.fonts.ready.then(() => {
                            setTimeout(() => {
                                window.focus();
                                window.print();
                            }, 200);
                        });
                    } else {
                        setTimeout(() => {
                            window.focus();
                            window.print();
                        }, 250);
                    }
                }
                window.onafterprint = () => {
                    try { window.close(); } catch(e) {}
                };
                if (document.readyState === 'complete') {
                    triggerPrint();
                } else {
                    window.addEventListener('load', triggerPrint);
                }
            <\/script>
        </body>
        </html>
    `);
    w.document.close();
}

// =============================================================================
// 7. LÓGICA DE ACCIONES MASIVAS
// =============================================================================

let currentBulkOrdersToPay = []; 
let currentBulkOrdersToDispatch = [];
let currentBulkOrdersToPack = [];

// --- A. ALISTAMIENTO MASIVO / RAPIDO CON SERIALES ---
export async function openBulkPackingModal(presetOrders, isMLFlow = false) {
    let candidateOrders = [];
    if (presetOrders && Array.isArray(presetOrders) && presetOrders.length > 0) {
        candidateOrders = presetOrders;
    } else {
        const checkboxes = document.querySelectorAll('.order-cb:checked');
        if (checkboxes.length === 0) {
            alert("Selecciona al menos un pedido de la tabla.");
            return;
        }
        const selectedIds = Array.from(checkboxes).map(cb => cb.value);
        const cachedOrders = window.adminOrdersCache || [];
        candidateOrders = cachedOrders.filter(o => selectedIds.includes(o.id));
    }

    currentBulkOrdersToPack = [];
    let omittedCount = 0;

    for (const o of candidateOrders) {
        if (!o) continue;
        const isFull = Boolean(o.isFull || o.isMlFull || o.logisticType === 'fulfillment');
        if (['ALISTADO', 'DESPACHADO', 'EN_RUTA', 'ENTREGADO', 'CANCELADO', 'CANCELACION_PENDIENTE', 'RECHAZADO', 'DEVUELTO', 'DEVOLUCION_PARCIAL'].includes(o.status) || o.cancellationPendingConfirm || isFull) {
            omittedCount++;
            continue;
        }
        currentBulkOrdersToPack.push(o);
    }

    if (currentBulkOrdersToPack.length === 0) {
        if (omittedCount > 0) {
            alert("Los pedidos seleccionados ya se encuentran alistados, despachados o cancelados.");
        } else {
            alert("No se encontraron pedidos pendientes de alistamiento.");
        }
        return;
    }

    const modal = getEl('bulk-packing-modal');
    if (!modal) return;
    modal.classList.remove('hidden');

    const channelBadge = getEl('bulk-pack-channel-badge');
    const storeBadge = getEl('bulk-pack-store-badge');
    const warningEl = getEl('bulk-pack-warning');
    const listContainer = getEl('bulk-pack-list');
    const ordersCountEl = getEl('bulk-pack-orders-count');
    const unitsCountEl = getEl('bulk-pack-units-count');
    const enteredCountEl = getEl('bulk-pack-entered-count');
    const totalSnsEl = getEl('bulk-pack-total-sns');
    const btnConfirm = getEl('btn-confirm-bulk-pack');
    const btnConfirmText = getEl('btn-confirm-bulk-pack-text');

    if (isMLFlow) {
        if (channelBadge) channelBadge.textContent = "MercadoLibre";
        if (storeBadge) {
            storeBadge.classList.remove('hidden');
            storeBadge.textContent = "Rotulos Abiertos";
        }
    } else {
        if (channelBadge) channelBadge.textContent = "Pedidos Convencionales / Masivo";
        if (storeBadge) storeBadge.classList.add('hidden');
    }

    if (warningEl) {
        if (omittedCount > 0) {
            warningEl.innerHTML = `<i class="fa-solid fa-triangle-exclamation mr-1.5"></i> Se omitieron ${omittedCount} pedidos que ya estaban alistados, despachados o cancelados.`;
            warningEl.classList.remove('hidden');
        } else {
            warningEl.classList.add('hidden');
        }
    }

    let totalUnits = 0;
    let htmlBuffer = '';

    currentBulkOrdersToPack.forEach((o, oIdx) => {
        const orderNum = o.internalOrderNumber ? `#${o.internalOrderNumber}` : (o.orderNumber || o.id.slice(0, 8).toUpperCase());
        const buyerName = o.buyerInfo?.name || o.userName || o.customerName || 'Cliente General';
        const buyerPhone = o.buyerInfo?.phone || o.phone || '';
        const buyerCity = o.shippingData?.city || o.buyerInfo?.city || o.city || '';
        const carrier = o.shippingCarrier || o.carrier || o.shippingData?.carrier || '';
        const items = Array.isArray(o.items) ? o.items : [];
        const isML = (o.source && o.source.startsWith('MERCADOLIBRE')) ||
                     o.channel === 'MERCADOLIBRE' ||
                     (o.paymentMethod && o.paymentMethod.startsWith('MERCADOLIBRE')) ||
                     String(o.id).startsWith('ML-') ||
                     String(o.id).startsWith('ML2-') ||
                     String(o.id).startsWith('ML3-');

        const mlStore = typeof window.getOrderMLStore === 'function' ? window.getOrderMLStore(o) : null;
        const storeNames = window.mlStoreNames || {};
        const storeLabel = mlStore ? (storeNames[mlStore] || `MELI ${mlStore}`) : 'MELI';

        let orderItemsHtml = '';

        const orderDraft = getDraftSerials(o.id, o);
        const orderDraftSerials = orderDraft?.serials || null;

        items.forEach((item, itemIdx) => {
            const qty = Number(item.quantity) || 1;
            totalUnits += qty;
            const img = item.mainImage || item.image || item.imageUrl || item.thumbnail || '../img/placeholder.png';
            const variants = [item.color, item.capacity, item.variant].filter(Boolean).join(' ');

            let inputsHtml = '';
            for (let u = 0; u < qty; u++) {
                let prefillVal = '';
                if (Array.isArray(item.sns) && item.sns[u]) {
                    prefillVal = item.sns[u];
                }
                const draftVal = orderDraftSerials ? orderDraftSerials[`${itemIdx}_${u}`] : undefined;
                if (draftVal !== undefined && draftVal !== '') {
                    prefillVal = draftVal;
                }

                inputsHtml += `
                    <div class="relative">
                        <i class="fa-solid fa-barcode absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 text-xs pointer-events-none"></i>
                        <input type="text"
                            data-order-id="${o.id}"
                            data-item-idx="${itemIdx}"
                            data-unit-idx="${u}"
                            data-product-id="${item.id || ''}"
                            data-product-name="${(item.name || item.title || '').replace(/"/g, '&quot;')}"
                            placeholder="Serial #${u + 1} (o N/A)"
                            value="${prefillVal}"
                            class="bulk-sn-input w-full rounded-xl py-2 pl-9 pr-3 text-xs font-mono font-bold outline-none uppercase border border-slate-200 bg-white text-brand-black focus:border-purple-600 focus:ring-1 focus:ring-purple-200 transition" />
                    </div>
                `;
            }

            orderItemsHtml += `
                <div class="p-3 bg-slate-50/80 rounded-xl border border-slate-200/70 flex flex-col sm:flex-row gap-3 items-start mb-2.5 last:mb-0">
                    <div class="w-12 h-12 rounded-lg bg-white border border-slate-200 p-1 shrink-0 flex items-center justify-center shadow-2xs">
                        <img src="${img}" class="max-w-full max-h-full object-contain" onerror="this.src='../img/placeholder.png'">
                    </div>
                    <div class="flex-grow w-full">
                        <div class="flex items-start justify-between gap-2 mb-1">
                            <div>
                                <h6 class="font-black text-xs text-brand-black uppercase leading-tight">${item.name || item.title || 'Producto'}</h6>
                                ${variants ? `<span class="text-[9px] font-semibold text-slate-500 uppercase">${variants}</span>` : ''}
                            </div>
                            <span class="text-xs font-black text-purple-700 bg-purple-50 px-2 py-0.5 rounded-md border border-purple-200 shrink-0">x${qty}</span>
                        </div>
                        <div class="grid grid-cols-1 sm:grid-cols-2 gap-2 mt-2">
                            ${inputsHtml}
                        </div>
                        <div class="flex justify-end mt-1.5">
                            <button type="button" onclick="window.toggleItemBulkNoSerial('${o.id}', ${itemIdx})" class="text-[9px] font-bold text-slate-500 hover:text-brand-black bg-white hover:bg-slate-100 px-2.5 py-1 rounded-md border border-slate-200 transition flex items-center gap-1 shadow-2xs">
                                <i class="fa-solid fa-ban text-amber-500 text-[8px]"></i> Marcar Sin Serial este item
                            </button>
                        </div>
                    </div>
                </div>
            `;
        });

        htmlBuffer += `
            <div class="bg-white border border-slate-200 rounded-2xl p-4 shadow-sm order-pack-card" data-order-id="${o.id}">
                <div class="flex items-center justify-between pb-3 mb-3 border-b border-slate-100 flex-wrap gap-2">
                    <div class="flex items-center gap-2.5">
                        <span class="w-7 h-7 rounded-lg bg-slate-900 text-white flex items-center justify-center font-black text-[10px]">
                            #${oIdx + 1}
                        </span>
                        <div>
                            <div class="flex items-center gap-2">
                                <span class="font-black text-sm text-brand-black uppercase tracking-tight">${orderNum}</span>
                                ${isML ? `<span class="bg-[#FFE600] text-black text-[8px] font-black px-2 py-0.5 rounded shadow-2xs border border-yellow-400 uppercase">${storeLabel}</span>` : `<span class="bg-slate-100 text-slate-700 text-[8px] font-black px-2 py-0.5 rounded uppercase">Web / Directa</span>`}
                            </div>
                            <div class="text-[10px] text-slate-500 font-semibold flex items-center gap-1.5 mt-0.5">
                                <span>${buyerName}</span>
                                ${buyerCity ? `<span class="text-slate-300">•</span><span>${buyerCity}</span>` : ''}
                                ${carrier ? `<span class="text-slate-300">•</span><span class="text-brand-cyan">${carrier}</span>` : ''}
                            </div>
                        </div>
                    </div>
                    <div class="flex items-center gap-2">
                        <button type="button" onclick="window.toggleOrderBulkNoSerial('${o.id}')" class="text-[9px] font-bold text-slate-600 hover:text-brand-black bg-slate-100 hover:bg-slate-200 px-2.5 py-1.5 rounded-lg border border-slate-200 transition flex items-center gap-1">
                            <i class="fa-solid fa-ban text-amber-500 text-[9px]"></i> Marcar Todo Sin Serial en este pedido
                        </button>
                    </div>
                </div>
                <div class="space-y-2">
                    ${orderItemsHtml}
                </div>
            </div>
        `;
    });

    if (listContainer) listContainer.innerHTML = htmlBuffer;
    if (ordersCountEl) ordersCountEl.textContent = currentBulkOrdersToPack.length;
    if (unitsCountEl) unitsCountEl.textContent = totalUnits;
    if (totalSnsEl) totalSnsEl.textContent = totalUnits;

    updateBulkPackCounters();
    setupBulkPackInputListeners();

    if (btnConfirm) btnConfirm.disabled = false;
    if (btnConfirmText) btnConfirmText.textContent = `Confirmar y Alistar ${currentBulkOrdersToPack.length} Pedidos`;
}

const bulkDraftSignatures = {};

async function saveBulkOrderDraftSerials(orderId) {
    if (!orderId) return;
    const orderInputs = Array.from(document.querySelectorAll(`.bulk-sn-input[data-order-id="${orderId}"]`));
    if (orderInputs.length === 0) return;

    const serials = {};
    let count = 0;
    orderInputs.forEach(inp => {
        const itemIdx = inp.getAttribute('data-item-idx');
        const unitIdx = inp.getAttribute('data-unit-idx');
        let val = (inp.value || '').trim().toUpperCase().replace(/[\/\\;\s]+$/, '');
        if (isNoSerial(val)) val = 'SIN-SERIAL';
        if (val) {
            serials[`${itemIdx}_${unitIdx}`] = val;
            count++;
        }
    });

    const sig = buildDraftSignature(serials);
    if (bulkDraftSignatures[orderId] === sig) return;
    const prevSig = bulkDraftSignatures[orderId];
    bulkDraftSignatures[orderId] = sig;

    const author = getDraftAuthorInfo();
    const nowMs = Date.now();
    const draftPayload = count > 0
        ? { serials, count, updatedAt: nowMs, updatedBy: author.updatedBy, updatedByName: author.updatedByName }
        : null;

    try {
        if (count > 0) {
            localStorage.setItem(`${DRAFT_SERIALS_KEY_PREFIX}${orderId}`, JSON.stringify({ orderId, savedAt: nowMs, count, serials, ...author }));
        } else {
            localStorage.removeItem(`${DRAFT_SERIALS_KEY_PREFIX}${orderId}`);
        }
        await updateDoc(doc(db, "orders", orderId), { alistamientoDraft: draftPayload });
        if (typeof notifyOrderPatchedLocally === 'function') {
            notifyOrderPatchedLocally(orderId, { alistamientoDraft: draftPayload });
        }
    } catch (e) {
        bulkDraftSignatures[orderId] = prevSig;
        console.warn("Error guardando borrador compartido en alistamiento masivo:", e);
    }
}

function updateBulkPackCounters() {
    const inputs = Array.from(document.querySelectorAll('.bulk-sn-input'));
    const total = inputs.length;
    const filled = inputs.filter(i => !!i.value.trim()).length;
    const enteredCountEl = document.getElementById('bulk-pack-entered-count');
    if (enteredCountEl) enteredCountEl.textContent = filled;
}

function setupBulkPackInputListeners() {
    const inputs = Array.from(document.querySelectorAll('.bulk-sn-input'));
    const seenOrders = new Set();
    inputs.forEach(inp => {
        const oid = inp.getAttribute('data-order-id');
        if (oid && !seenOrders.has(oid)) {
            seenOrders.add(oid);
            const cachedOrd = findCachedOrderById(oid);
            const cloudD = extractCloudDraft(cachedOrd);
            bulkDraftSignatures[oid] = buildDraftSignature(cloudD?.serials || {});
        }
    });

    inputs.forEach((input, index) => {
        const applyStyle = () => {
            const val = input.value.trim().toUpperCase();
            if (isNoSerial(val)) {
                input.classList.add('bg-amber-50', 'text-amber-800', 'border-amber-300');
                input.classList.remove('bg-white', 'text-brand-black', 'border-slate-200');
            } else {
                input.classList.remove('bg-amber-50', 'text-amber-800', 'border-amber-300');
                input.classList.add('bg-white', 'text-brand-black', 'border-slate-200');
            }
        };
        applyStyle();

        input.addEventListener('input', () => {
            applyStyle();
            updateBulkPackCounters();
        });

        const syncOrderDraft = () => {
            let val = input.value.trim().toUpperCase().replace(/[\/\\;\s]+$/, '');
            if (isNoSerial(val)) val = 'SIN-SERIAL';
            if (input.value !== val) input.value = val;
            applyStyle();
            updateBulkPackCounters();
            const oid = input.getAttribute('data-order-id');
            if (oid) saveBulkOrderDraftSerials(oid);
        };

        input.addEventListener('change', syncOrderDraft);
        input.addEventListener('blur', syncOrderDraft);

        input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                syncOrderDraft();
                const nextInput = inputs.slice(index + 1).find(i => !i.value.trim()) || inputs[index + 1];
                if (nextInput) {
                    nextInput.focus();
                    nextInput.select();
                }
            }
        });
    });

    const firstEmpty = inputs.find(i => !i.value.trim());
    if (firstEmpty) {
        setTimeout(() => firstEmpty.focus(), 150);
    }
}

export function closeBulkPackingModal() {
    const modal = document.getElementById('bulk-packing-modal');
    if (modal) modal.classList.add('hidden');
}

export function toggleItemBulkNoSerial(orderId, itemIdx) {
    const inputs = Array.from(document.querySelectorAll(`.bulk-sn-input[data-order-id="${orderId}"][data-item-idx="${itemIdx}"]`));
    const allNoSerial = inputs.every(i => isNoSerial(i.value));
    inputs.forEach(i => {
        i.value = allNoSerial ? '' : 'SIN-SERIAL';
        i.dispatchEvent(new Event('input'));
    });
    saveBulkOrderDraftSerials(orderId);
}

export function toggleOrderBulkNoSerial(orderId) {
    const inputs = Array.from(document.querySelectorAll(`.bulk-sn-input[data-order-id="${orderId}"]`));
    const allNoSerial = inputs.every(i => isNoSerial(i.value));
    inputs.forEach(i => {
        i.value = allNoSerial ? '' : 'SIN-SERIAL';
        i.dispatchEvent(new Event('input'));
    });
    saveBulkOrderDraftSerials(orderId);
}

export function bulkMarkAllNoSerial() {
    const inputs = Array.from(document.querySelectorAll('.bulk-sn-input'));
    const allNoSerial = inputs.every(i => isNoSerial(i.value));
    const affectedOrders = new Set();
    inputs.forEach(i => {
        i.value = allNoSerial ? '' : 'SIN-SERIAL';
        i.dispatchEvent(new Event('input'));
        const oid = i.getAttribute('data-order-id');
        if (oid) affectedOrders.add(oid);
    });
    affectedOrders.forEach(oid => saveBulkOrderDraftSerials(oid));
}

export async function processBulkPacking() {
    if (!currentBulkOrdersToPack || currentBulkOrdersToPack.length === 0) {
        alert("No hay pedidos activos para alistar.");
        return;
    }

    const btn = getEl('btn-confirm-bulk-pack');
    const originalText = btn ? btn.innerHTML : '';
    if (btn) {
        btn.disabled = true;
        btn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin mr-1.5"></i> Validando seriales...';
    }

    try {
        const allSnsInBulk = [];
        const orderUpdates = [];

        for (const order of currentBulkOrdersToPack) {
            const orderNum = order.internalOrderNumber ? `#${order.internalOrderNumber}` : order.id.slice(0, 8).toUpperCase();
            const clientName = order.buyerInfo?.name || order.userName || order.customerName || 'Cliente';
            const clientPhone = order.buyerInfo?.phone || order.phone || '';
            const items = order.items || [];
            const updatedItems = [];
            const orderSns = [];

            for (let idx = 0; idx < items.length; idx++) {
                const item = items[idx];
                const qty = Number(item.quantity) || 1;
                const inputs = Array.from(document.querySelectorAll(`.bulk-sn-input[data-order-id="${order.id}"][data-item-idx="${idx}"]`));
                const sns = inputs.map(i => {
                    const val = (i.value || '').trim().toUpperCase();
                    return isNoSerial(val) ? 'SIN-SERIAL' : val;
                });

                if (sns.length < qty) {
                    throw new Error(`Faltan campos de serial para "${item.name || item.title}" en el pedido ${orderNum}.`);
                }

                const emptyIdx = sns.findIndex(s => !s);
                if (emptyIdx !== -1) {
                    const emptyInput = inputs[emptyIdx];
                    if (emptyInput) {
                        emptyInput.classList.add('border-rose-500', 'bg-rose-50');
                        emptyInput.focus();
                        setTimeout(() => emptyInput.classList.remove('border-rose-500', 'bg-rose-50'), 3500);
                    }
                    throw new Error(`Falta ingresar el serial de la unidad #${emptyIdx + 1} de "${item.name || item.title}" en el pedido ${orderNum}. Si el producto no tiene serial físico, pulsa "Marcar Sin Serial".`);
                }

                for (const sn of sns) {
                    if (!isNoSerial(sn)) {
                        if (orderSns.some(x => !isNoSerial(x.sn) && x.sn === sn)) {
                            throw new Error(`El serial "${sn}" está duplicado dentro del pedido ${orderNum}. Cada unidad debe tener un serial diferente.`);
                        }
                    }
                    orderSns.push({
                        sn,
                        itemId: item.id || '',
                        itemName: item.name || item.title || 'Producto',
                        itemColor: item.color || null,
                        itemCapacity: item.capacity || null,
                        sku: item.sku || '',
                        orderId: order.id,
                        orderNum,
                        clientName,
                        clientPhone
                    });
                }

                updatedItems.push({ ...item, sns });
            }

            allSnsInBulk.push(...orderSns);
            orderUpdates.push({ order, updatedItems });
        }

        for (let i = 0; i < allSnsInBulk.length; i++) {
            const snObjA = allSnsInBulk[i];
            if (isNoSerial(snObjA.sn)) continue;
            for (let j = i + 1; j < allSnsInBulk.length; j++) {
                const snObjB = allSnsInBulk[j];
                if (!isNoSerial(snObjB.sn) && snObjA.sn === snObjB.sn) {
                    throw new Error(`El serial "${snObjA.sn}" está repetido entre dos pedidos distintos (${snObjA.orderNum} y ${snObjB.orderNum}).`);
                }
            }
        }

        if (btn) btn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin mr-1.5"></i> Verificando inventario...';

        const serialDocsToUpdate = [];
        const unregisteredSerials = [];

        for (const itemSn of allSnsInBulk) {
            if (isNoSerial(itemSn.sn)) continue;

            const q = query(collection(db, "product_serials"), where("serialNumber", "==", itemSn.sn));
            const snap = await getDocs(q);

            if (snap.empty) {
                unregisteredSerials.push(itemSn);
                continue;
            }

            const matchingDoc = snap.docs.find(d => d.data().productId === itemSn.itemId);
            if (!matchingDoc) {
                const other = snap.docs[0].data();
                throw new Error(`El serial "${itemSn.sn}" pertenece a otro producto ("${other.productName || 'otro equipo'}"), no a "${itemSn.itemName}".`);
            }

            const sData = matchingDoc.data();
            if (sData.status === 'DISPATCHED' && sData.orderId && sData.orderId !== itemSn.orderId) {
                const prevNum = sData.orderInternalNumber || sData.orderId.slice(0, 6).toUpperCase();
                throw new Error(`El serial "${itemSn.sn}" ya fue despachado en la orden #${prevNum}. No se puede volver a despachar.`);
            }

            serialDocsToUpdate.push({ ref: matchingDoc.ref, ...itemSn });
        }

        if (unregisteredSerials.length > 0) {
            const listMsg = unregisteredSerials.map(u => `• [${u.sn}] en orden ${u.orderNum} (${u.itemName})`).slice(0, 10).join('\n');
            const moreMsg = unregisteredSerials.length > 10 ? `\n... y ${unregisteredSerials.length - 10} más.` : '';
            const confirmMsg = `REGULARIZACION DE SERIALES ANTIGUOS:\n\nLos siguientes ${unregisteredSerials.length} serial(es) no se encontraron en compras previas:\n\n${listMsg}${moreMsg}\n\n¿Deseas registrarlos automáticamente como "Inventario Inicial / Regularizado" y alistar estos pedidos?`;
            if (!window.confirm(confirmMsg)) {
                throw new Error("Alistamiento masivo cancelado por el usuario.");
            }
        }

        if (btn) btn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin mr-1.5"></i> Guardando alistamientos...';

        const now = new Date();
        let batch = writeBatch(db);
        let ops = 0;

        for (const item of serialDocsToUpdate) {
            batch.update(item.ref, {
                status: 'DISPATCHED',
                orderId: item.orderId,
                orderInternalNumber: item.orderNum,
                clientName: item.clientName,
                clientPhone: item.clientPhone,
                dispatchedAt: now,
                updatedAt: now
            });
            ops++;
            if (ops >= 400) { await batch.commit(); batch = writeBatch(db); ops = 0; }
        }

        for (const item of unregisteredSerials) {
            const newRef = doc(collection(db, "product_serials"));
            batch.set(newRef, {
                serialNumber: item.sn,
                productId: item.itemId,
                productName: item.itemName,
                sku: item.sku || '',
                color: item.itemColor || null,
                capacity: item.itemCapacity || null,
                status: 'DISPATCHED',
                supplierName: 'Inventario Inicial / Regularizado',
                source: 'REGULARIZADO_ALISTAMIENTO',
                orderId: item.orderId,
                orderInternalNumber: item.orderNum,
                clientName: item.clientName,
                clientPhone: item.clientPhone,
                dispatchedAt: now,
                createdAt: now,
                updatedAt: now
            });
            ops++;
            if (ops >= 400) { await batch.commit(); batch = writeBatch(db); ops = 0; }
        }

        for (const { order, updatedItems } of orderUpdates) {
            batch.update(doc(db, "orders", order.id), {
                items: updatedItems,
                status: 'ALISTADO',
                alistamientoDraft: null,
                updatedAt: now
            });
            ops++;
            if (ops >= 400) { await batch.commit(); batch = writeBatch(db); ops = 0; }
        }

        if (ops > 0) {
            await batch.commit();
        }

        orderUpdates.forEach(({ order }) => {
            if (typeof clearDraftSerials === 'function') clearDraftSerials(order.id);
        });

        document.querySelectorAll('.order-cb').forEach(cb => cb.checked = false);
        const selAll = document.getElementById('select-all-orders');
        if (selAll) selAll.checked = false;
        if (typeof window.updateBulkActionBar === 'function') window.updateBulkActionBar();

        closeBulkPackingModal();

        if (typeof showActionToast === 'function') {
            showActionToast(`${orderUpdates.length} pedidos alistados con éxito y seriales vinculados.`, 'success');
        } else {
            alert(`${orderUpdates.length} pedidos alistados con éxito.`);
        }

        if (typeof window.renderOrdersFromMemory === 'function') {
            window.renderOrdersFromMemory();
        }

    } catch (e) {
        console.error("Error en processBulkPacking:", e);
        const msg = e?.message || (typeof e === 'string' ? e : "Error al procesar alistamiento masivo.");
        if (typeof showActionToast === 'function') {
            showActionToast(msg, "error");
        } else {
            alert(msg);
        }
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.innerHTML = originalText;
        }
    }
}

// --- B. COBRO MASIVO ---
export async function openBulkPaymentModal() {
    const checkboxes = document.querySelectorAll('.order-cb:checked');
    if(checkboxes.length === 0) return alert("Selecciona al menos un pedido.");
    
    const selectedIds = Array.from(checkboxes).map(cb => cb.value);
    currentBulkOrdersToPay = [];
    let totalToCollect = 0;
    let omittedCount = 0;

    const cachedOrders = window.adminOrdersCache || [];

    for (const id of selectedIds) {
        const o = cachedOrders.find(order => order.id === id);
        if (o) {
            const total = Number(o.total) || 0;
            const paid = Number(o.amountPaid) || 0;
            const refunded = Number(o.refundedAmount) || 0;
            let pending = total - paid - refunded;
            
            if (pending > 0 && !['CANCELADO', 'RECHAZADO', 'DEVUELTO'].includes(o.status)) {
                currentBulkOrdersToPay.push({ pendingAmt: pending, ...o });
                totalToCollect += pending;
            } else {
                omittedCount++;
            }
        }
    }

    getEl('bulk-payment-modal').classList.remove('hidden');

    const warningEl = getEl('bulk-pay-warning');
    if (omittedCount > 0) {
        warningEl.innerHTML = `<i class="fa-solid fa-triangle-exclamation"></i> Se omitieron ${omittedCount} pedidos porque ya están 100% pagados o fueron cancelados.`;
        warningEl.classList.remove('hidden');
    } else {
        warningEl.classList.add('hidden');
    }

    if (currentBulkOrdersToPay.length === 0) {
        getEl('bulk-pay-total').textContent = "$0";
        getEl('btn-confirm-bulk-pay').disabled = true;
        return alert("Ninguno de los pedidos seleccionados tiene saldo pendiente por cobrar.");
    }

    getEl('bulk-pay-count').textContent = currentBulkOrdersToPay.length;
    getEl('bulk-pay-total').textContent = `$${totalToCollect.toLocaleString('es-CO')}`;
    
    const selectAcc = getEl('bulk-pay-account-select');
    const accounts = await loadAccountsCached();
    let ops = '<option value="">Seleccione Cuenta...</option>';
    accounts.forEach(acc => {
        ops += `<option value="${acc.id}">${acc.name} (${acc.type})</option>`;
    });
    selectAcc.innerHTML = ops;
    
    getEl('btn-confirm-bulk-pay').disabled = false;
}

export async function processBulkPayment() {
    const accId = getEl('bulk-pay-account-select').value;
    if (!accId) return alert("Debes seleccionar una cuenta de destino.");

    const btn = getEl('btn-confirm-bulk-pay');
    const originalText = btn.innerHTML;
    btn.disabled = true; btn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin"></i> Procesando Transacción...';

    try {
        await runTransaction(db, async (t) => {
            const accRef = doc(db, "accounts", accId);
            const accDoc = await t.get(accRef);
            if (!accDoc.exists()) throw "La cuenta seleccionada no existe.";
            
            const orderRefs = currentBulkOrdersToPay.map(o => doc(db, "orders", o.id));
            const oSnaps = await Promise.all(orderRefs.map(ref => t.get(ref)));

            const orderDocsToUpdate = [];
            let totalAmountCollected = 0;

            oSnaps.forEach((oSnap) => {
                if(oSnap.exists()) {
                    const oData = oSnap.data();
                    const pending = (oData.total || 0) - (oData.amountPaid || 0) - (oData.refundedAmount || 0);
                    if (pending > 0) {
                        orderDocsToUpdate.push({ ref: oSnap.ref, data: oData, payAmt: pending });
                        totalAmountCollected += pending;
                    }
                }
            });

            if (totalAmountCollected <= 0) throw "No hay saldos por cobrar confirmados por el servidor.";

            const newBalance = (accDoc.data().balance || 0) + totalAmountCollected;
            t.update(accRef, { balance: newBalance });

            for (const o of orderDocsToUpdate) {
                const newAmountPaid = (o.data.amountPaid || 0) + o.payAmt;
                
                let nextStatus = o.data.status; 
                if (['PENDIENTE', 'PENDIENTE_PAGO'].includes(o.data.status)) {
                    nextStatus = 'PAGADO';
                }

                // Trigger al Store (updatedAt)
                t.update(o.ref, {
                    status: nextStatus,
                    paymentStatus: 'PAID',
                    amountPaid: newAmountPaid, 
                    paymentMethod: o.data.paymentMethod || 'MANUAL', 
                    paymentAccountId: accId,
                    paymentDate: serverTimestamp(),
                    updatedAt: serverTimestamp()
                });

                const expenseRef = doc(collection(db, "expenses"));
                t.set(expenseRef, {
                    amount: o.payAmt,
                    category: "Ingreso Ventas Manual (Masivo)",
                    description: `Cobro Masivo Orden #${o.ref.id.slice(0,8)}`,
                    paymentMethod: accDoc.data().name,
                    supplierName: o.data.userName || "Cliente",
                    date: serverTimestamp(),
                    createdAt: serverTimestamp(),
                    type: 'INCOME',
                    orderId: o.ref.id
                });
            }
        });

        alert("Cobro masivo registrado exitosamente.");
        getEl('bulk-payment-modal').classList.add('hidden');
        document.querySelectorAll('.order-cb').forEach(cb => cb.checked = false);

    } catch (e) {
        console.error(e);
        alert("Error procesando cobros: " + (e.message || e));
    } finally {
        btn.disabled = false; btn.innerHTML = originalText;
    }
}

// --- C. DESPACHO MASIVO ---
export async function openBulkDispatchModal() {
    const checkboxes = document.querySelectorAll('.order-cb:checked');
    if(checkboxes.length === 0) return alert("Selecciona al menos un pedido.");

    const selectedIds = Array.from(checkboxes).map(cb => cb.value);
    currentBulkOrdersToDispatch = [];
    let omittedCount = 0;

    const listContainer = getEl('bulk-dispatch-list');
    getEl('bulk-dispatch-modal').classList.remove('hidden');

    const cachedOrders = window.adminOrdersCache || [];
    let htmlList = '';

    for (const id of selectedIds) {
        const o = cachedOrders.find(order => order.id === id);
        if (o) {
            if (['DESPACHADO', 'ENTREGADO', 'CANCELADO', 'CANCELACION_PENDIENTE', 'RECHAZADO', 'DEVUELTO'].includes(o.status) || o.cancellationPendingConfirm) {
                omittedCount++;
                continue; 
            }

            currentBulkOrdersToDispatch.push(o);
            
            const clientName = o.buyerInfo?.name || o.userName || 'Cliente';
            const orderNum = o.internalOrderNumber ? `#${o.internalOrderNumber}` : o.id.slice(0,6);
            
            htmlList += `
            <div class="flex flex-col md:flex-row items-start md:items-center justify-between gap-3 p-3 bg-slate-50 border border-gray-100 rounded-xl mb-2">
                <div>
                    <p class="font-black text-xs text-brand-black">${orderNum} - ${clientName.toUpperCase()}</p>
                    <p class="text-[9px] font-bold text-gray-400">${o.shippingData?.city || 'Ciudad no definida'}</p>
                </div>
                <input type="text" id="bulk-track-${o.id}" placeholder="Escanear/Escribir Guía" class="w-full md:w-48 bg-white border border-gray-200 text-xs font-mono font-bold p-2 rounded-lg outline-none focus:border-blue-500">
            </div>
            `;
        }
    }

    const warningEl = getEl('bulk-disp-warning');
    if (omittedCount > 0) {
        warningEl.innerHTML = `<i class="fa-solid fa-triangle-exclamation"></i> Se omitieron ${omittedCount} pedidos porque ya fueron despachados, entregados o cancelados.`;
        warningEl.classList.remove('hidden');
    } else {
        warningEl.classList.add('hidden');
    }

    if (currentBulkOrdersToDispatch.length === 0) {
        listContainer.innerHTML = `<p class="text-center text-red-500 font-bold py-4">Ninguno de los pedidos seleccionados es válido para despachar.</p>`;
        getEl('btn-confirm-bulk-dispatch').disabled = true;
        return;
    }

    getEl('btn-confirm-bulk-dispatch').disabled = false;
    getEl('bulk-disp-count').textContent = currentBulkOrdersToDispatch.length;
    listContainer.innerHTML = htmlList;
}

export async function processBulkDispatch() {
    const carrier = getEl('bulk-dispatch-carrier').value;
    if (!carrier) return alert("Por favor, selecciona una Transportadora Global.");

    const updatesToApply = [];
    for (const order of currentBulkOrdersToDispatch) {
        const trackInput = getEl(`bulk-track-${order.id}`);
        const trackingNum = trackInput ? trackInput.value.trim() : "";
        
        if (!trackingNum) {
            return alert(`Te falta asignar el número de guía para la orden ${order.internalOrderNumber || order.id.slice(0,6)}.`);
        }
        
        updatesToApply.push({ id: order.id, tracking: trackingNum });
    }

    const btn = getEl('btn-confirm-bulk-dispatch');
    const originalText = btn.innerHTML;
    btn.disabled = true; btn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin"></i> Despachando...';

    try {
        let batch = writeBatch(db); 
        let opsCount = 0;

        for (const update of updatesToApply) {
            const oRef = doc(db, "orders", update.id);
            // Trigger al Store
            batch.update(oRef, {
                status: 'DESPACHADO', 
                shippingCarrier: carrier, 
                shippingTracking: update.tracking, 
                shippedAt: serverTimestamp(),
                updatedAt: serverTimestamp()
            });
            opsCount++;

            if (opsCount >= 450) {
                await batch.commit();
                batch = writeBatch(db); 
                opsCount = 0;
            }
        }

        if (opsCount > 0) await batch.commit();

        alert("¡Despacho Masivo Exitoso!");
        getEl('bulk-dispatch-modal').classList.add('hidden');
        document.querySelectorAll('.order-cb').forEach(cb => cb.checked = false); 

    } catch (e) {
        console.error(e);
        alert("Error despachando: " + (e.message || e));
    } finally {
        btn.disabled = false; btn.innerHTML = originalText;
    }
}

// --- EXPORTAR AL WINDOW ---
window.confirmOrderCancellation = confirmOrderCancellation;
window.confirmFullOrderCancellation = confirmFullOrderCancellation;
window.cancelAllPendingFullOrders = cancelAllPendingFullOrders;
window.reportCancellationConflict = reportCancellationConflict;
window.generateLabels = generateLabels;
window.openBulkPaymentModal = openBulkPaymentModal;
window.processBulkPayment = processBulkPayment;
window.openBulkDispatchModal = openBulkDispatchModal;
window.processBulkDispatch = processBulkDispatch;
window.openBulkPackingModal = openBulkPackingModal;
window.processBulkPacking = processBulkPacking;
window.closeBulkPackingModal = closeBulkPackingModal;
window.toggleItemBulkNoSerial = toggleItemBulkNoSerial;
window.toggleOrderBulkNoSerial = toggleOrderBulkNoSerial;
window.bulkMarkAllNoSerial = bulkMarkAllNoSerial;
window.openPaymentModal = openPaymentModal;
window.printSelectedLabels = (ordersArray) => {
    let ordersToProcess = ordersArray;
    if (!ordersToProcess || !Array.isArray(ordersToProcess) || ordersToProcess.length === 0) {
        const checkboxes = document.querySelectorAll('.order-cb:checked');
        if (checkboxes.length === 0) {
            alert("Por favor, selecciona al menos un pedido marcando las casillas de la tabla.");
            return;
        }
        const selectedIds = Array.from(checkboxes).map(cb => cb.value);
        const cache = window.adminOrdersCache || [];
        ordersToProcess = cache.filter(o => selectedIds.includes(o.id));
        if (ordersToProcess.length === 0) {
            alert("No se encontraron los datos de los pedidos seleccionados en la memoria.");
            return;
        }
    }
    const cancelledPending = ordersToProcess.filter(o => o.cancellationPendingConfirm || o.status === 'CANCELACION_PENDIENTE');
    if (cancelledPending.length > 0) {
        alert("Atencion: Se han seleccionado pedidos con cancelacion pendiente en MercadoLibre. Esos pedidos fueron omitidos para evitar rotulado y despacho erroneo.");
    }
    const validOrders = ordersToProcess.filter(o => !o.cancellationPendingConfirm && o.status !== 'CANCELACION_PENDIENTE');
    if (validOrders.length === 0) {
        alert("No hay pedidos validos para generar rotulo.");
        return;
    }
    generateLabels(validOrders);
};

window.recalcMLFinances = async function(orderId) {
    const btn = document.getElementById(`btn-recalc-ml-${orderId}`);
    if (btn) {
        btn.disabled = true;
        btn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin text-[8px]"></i> Recalculando...';
    }
    try {
        const recalcFn = httpsCallable(functions, 'recalcMLOrderFinances');
        await recalcFn({ orderId });
        if (typeof showActionToast === 'function') {
            showActionToast('Comisiones recalculadas con éxito desde MercadoLibre', 'success', 3000);
        } else {
            alert('Comisiones recalculadas con éxito desde MercadoLibre');
        }
        if (typeof window.viewOrderDetail === 'function') {
            window.viewOrderDetail(orderId);
        }
    } catch (e) {
        console.error("Error recalculando finanzas ML:", e);
        if (typeof showActionToast === 'function') {
            showActionToast('Error al recalcular: ' + e.message, 'error', 4000);
        } else {
            alert('Error al recalcular: ' + e.message);
        }
        if (btn) {
            btn.disabled = false;
            btn.innerHTML = '<i class="fa-solid fa-rotate text-[8px]"></i> Recalcular';
        }
    }
};

window.openMercadoLibreLabel = function(orderId) {
    let functionsUrl = "https://us-central1-pixeltechcol.cloudfunctions.net/getMercadoLibreLabel";
    if (window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1") {
        functionsUrl = "http://localhost:5001/pixeltechcol/us-central1/getMercadoLibreLabel";
    }
    window.open(`${functionsUrl}?orderId=${orderId}`, '_blank');

    const cache = window.adminOrdersCache || [];
    const targetOrder = cache.find(o => o.id === orderId);
    if (targetOrder && !['ALISTADO', 'DESPACHADO', 'EN_RUTA', 'ENTREGADO', 'CANCELADO', 'CANCELACION_PENDIENTE', 'RECHAZADO', 'DEVUELTO', 'DEVOLUCION_PARCIAL'].includes(targetOrder.status) && !targetOrder.cancellationPendingConfirm) {
        setTimeout(() => {
            if (typeof window.openBulkPackingModal === 'function') {
                window.openBulkPackingModal([targetOrder], true);
            }
        }, 500);
    }
};

// ==========================================================================
// IMPORTACIÓN MANUAL DE PEDIDOS DESDE MERCADOLIBRE (CONSOLA O INTERFAZ)
// ==========================================================================
window.importMercadoLibreOrder = async function(orderIdInput, storeNumber = 1) {
    if (!orderIdInput) {
        const errorMsg = "Debes proporcionar el ID del pedido de MercadoLibre (ej: importMercadoLibreOrder('2000001234567890') o importMercadoLibreOrder('2000001234567890', 2))";
        console.warn(errorMsg);
        alert(errorMsg);
        return;
    }

    const strId = String(orderIdInput).trim();
    let targetStore = Number(storeNumber) || 1;

    // Detectar prefijo de tienda si se pasó en el string
    if (strId.toUpperCase().startsWith('ML3-') || strId.toUpperCase().startsWith('ML3_')) {
        targetStore = 3;
    } else if (strId.toUpperCase().startsWith('ML2-') || strId.toUpperCase().startsWith('ML2_')) {
        targetStore = 2;
    } else if (strId.toUpperCase().startsWith('ML-') || strId.toUpperCase().startsWith('ML1-')) {
        targetStore = 1;
    }

    const cleanId = strId.replace(/\D/g, '');
    if (!cleanId) {
        console.error("No se encontraron dígitos en el ID del pedido:", orderIdInput);
        alert("El ID del pedido debe contener números válidos.");
        return;
    }

    const webhookUrls = {
        1: "https://us-central1-pixeltechcol.cloudfunctions.net/mercadolibreWebhook",
        2: "https://us-central1-pixeltechcol.cloudfunctions.net/mercadolibreStore2Webhook",
        3: "https://us-central1-pixeltechcol.cloudfunctions.net/mercadolibreStore3Webhook"
    };

    const targetUrl = webhookUrls[targetStore] || webhookUrls[1];
    const fullEndpoint = `${targetUrl}?topic=orders_v2&resource=/orders/${cleanId}`;

    console.log(`[Import ML] Conectando con MercadoLibre para importar orden #${cleanId} (Tienda ${targetStore})...`);
    if (typeof showActionToast === 'function') {
        showActionToast(`Importando pedido #${cleanId} desde MercadoLibre (Tienda ${targetStore})...`, 'info', 4000);
    }

    try {
        const res = await fetch(fullEndpoint, {
            method: 'GET',
            headers: { 'Accept': 'text/plain, application/json' }
        });

        const textResponse = await res.text();
        console.log(`[Import ML] Respuesta de Cloud Function:`, textResponse);

        if (res.ok) {
            const successMsg = `¡Pedido #${cleanId} importado exitosamente desde MercadoLibre (Tienda ${targetStore})!`;
            if (typeof showActionToast === 'function') {
                showActionToast(successMsg, 'success', 5000);
            } else {
                alert(successMsg);
            }
            if (window.SmartAdminOrdersSync && typeof window.SmartAdminOrdersSync.syncAndRender === 'function') {
                window.SmartAdminOrdersSync.syncAndRender();
            }
            return textResponse;
        } else {
            throw new Error(textResponse || `Error HTTP ${res.status}`);
        }
    } catch (err) {
        console.warn(`[Import ML] Petición directa reportó: ${err.message}. Reintentando vía POST background...`);
        try {
            await fetch(fullEndpoint, { method: 'POST', mode: 'no-cors' });
            console.log(`[Import ML] Petición enviada al webhook en segundo plano. La orden se procesará en Firestore en unos segundos.`);
            if (typeof showActionToast === 'function') {
                showActionToast(`Solicitud enviada para orden #${cleanId}. Procesando en segundo plano...`, 'info', 4000);
            }
        } catch (postErr) {
            console.error(`[Import ML] Error importando orden #${cleanId}:`, postErr);
            alert(`Error importando orden: ${postErr.message}`);
        }
    }
};

window.importarPedidoML = window.importMercadoLibreOrder;

// ==========================================================================
// VINCULACION / ENLACE DE PRODUCTOS SIN SKU A CATALOGO LOCAL
// ==========================================================================
window.linkModalState = {
    orderId: null,
    itemIndex: null,
    selectedProduct: null,
    selectedVariantIndex: -1,
    targetBranch: 'bodega'
};

window.openLinkProductModal = async function(orderId, itemIndex) {
    if (!orderId || itemIndex === undefined || itemIndex === null) return;
    
    // Validar permisos
    if (auth.currentUser) {
        try {
            const uDoc = await getDoc(doc(db, "users", auth.currentUser.uid));
            if (!uDoc.exists() || !['admin', 'developer', 'ventas'].includes(uDoc.data().role)) {
                alert("Acceso denegado: Solo administradores, desarrolladores y ventas pueden enlazar productos.");
                return;
            }
        } catch(e) {
            console.error("Error validando rol de usuario:", e);
        }
    }

    const orderData = window.currentOrderData || null;
    if (!orderData || !orderData.items || !orderData.items[itemIndex]) {
        alert("No se encontro la informacion del item en la orden activa.");
        return;
    }

    const item = orderData.items[itemIndex];
    const isFullOrder = Boolean(orderData.isFull || orderData.isMlFull || orderData.logisticType === 'fulfillment' || orderData.shippingType === 'FULL');
    const defaultBranch = isFullOrder ? 'full' : 'bodega';

    window.linkModalState = {
        orderId: orderId,
        itemIndex: itemIndex,
        selectedProduct: null,
        selectedVariantIndex: -1,
        targetBranch: defaultBranch
    };

    // Asegurar que editProductsCache este cargado
    if (!editProductsCache || editProductsCache.length === 0) {
        try {
            const snap = await getDocs(collection(db, "products"));
            editProductsCache = snap.docs.map(d => ({ id: d.id, ...d.data() }));
        } catch(err) {
            console.error("Error cargando productos para enlace:", err);
        }
    }

    // Llenar informacion del item actual en el modal
    const itemNameEl = getEl('link-modal-item-name');
    const itemSkuEl = getEl('link-modal-item-sku');
    const itemPriceEl = getEl('link-modal-item-price');
    const itemQtyEl = getEl('link-modal-item-qty');
    const branchSelectEl = getEl('link-product-branch-select');
    const deductCheckboxEl = getEl('link-product-deduct-stock');

    if (itemNameEl) itemNameEl.textContent = item.name || item.title || 'Producto';
    if (itemSkuEl) itemSkuEl.textContent = `SKU: ${item.sku || item.id || 'Sin SKU'}`;
    if (itemPriceEl) itemPriceEl.textContent = formatCurrency(item.price || 0);
    const orderCreatedAt = orderData.createdAt?.toDate ? orderData.createdAt.toDate() : (orderData.createdAt?.seconds ? new Date(orderData.createdAt.seconds * 1000) : new Date(orderData.createdAt || 0));
    const isPreAudit = Boolean(orderData.isHistoricalPreAudit) || (orderCreatedAt > 0 && orderCreatedAt <= new Date('2026-10-30T23:28:30.000Z'));
    const isAlreadyDeducted = isPreAudit || Boolean(item.stockDeducted) || (Boolean(orderData.isStockDeducted) && Boolean(item.isLinkedToCatalog));

    if (branchSelectEl) branchSelectEl.value = defaultBranch;
    if (deductCheckboxEl) {
        deductCheckboxEl.checked = !isAlreadyDeducted;
        deductCheckboxEl.disabled = isAlreadyDeducted;
    }

    // Resetear buscador y seleccion
    const searchInput = getEl('link-product-search');
    if (searchInput) searchInput.value = '';
    window.clearSelectedProductToLink();
    window.renderProductSearchResults('');

    const modal = getEl('modal-link-product');
    if (modal) modal.classList.remove('hidden');
};

window.closeLinkProductModal = function() {
    const modal = getEl('modal-link-product');
    if (modal) modal.classList.add('hidden');
    window.linkModalState = {
        orderId: null,
        itemIndex: null,
        selectedProduct: null,
        selectedVariantIndex: -1,
        targetBranch: 'bodega'
    };
};

window.searchProductsToLink = function(queryStr) {
    window.renderProductSearchResults(queryStr);
};

window.renderProductSearchResults = function(queryStr) {
    const container = getEl('link-product-results');
    if (!container) return;

    const term = normalizeText(queryStr || '').trim();
    const products = editProductsCache || [];

    if (!term) {
        const initialList = products.slice(0, 8);
        if (initialList.length === 0) {
            container.innerHTML = '<div class="p-4 text-center text-xs text-gray-400 font-bold">No hay productos en el catalogo.</div>';
            return;
        }
        container.innerHTML = initialList.map(p => window.generateProductSearchResultItemHtml(p)).join('');
        return;
    }

    const filtered = products.filter(p => {
        const nameMatch = normalizeText(p.name || '').includes(term);
        const skuMatch = normalizeText(p.sku || '').includes(term);
        const refMatch = normalizeText(p.reference || '').includes(term);
        const comboMatch = Array.isArray(p.combinations) && p.combinations.some(c => 
            normalizeText(c.sku || '').includes(term) ||
            normalizeText(c.color || '').includes(term) ||
            normalizeText(c.capacity || '').includes(term)
        );
        return nameMatch || skuMatch || refMatch || comboMatch;
    }).slice(0, 15);

    if (filtered.length === 0) {
        container.innerHTML = `<div class="p-4 text-center text-xs text-gray-400 font-bold">No se encontraron productos para "${queryStr}".</div>`;
        return;
    }

    container.innerHTML = filtered.map(p => window.generateProductSearchResultItemHtml(p)).join('');
};

window.generateProductSearchResultItemHtml = function(product) {
    const img = product.mainImage || product.image || '/img/placeholder-tech.webp';
    const totalStock = Number(product.stock) || 0;
    const hasCombos = Array.isArray(product.combinations) && product.combinations.length > 0;
    const comboCount = hasCombos ? product.combinations.length : 0;
    const variantsText = hasCombos ? `${comboCount} variante${comboCount > 1 ? 's' : ''}` : 'Sin variantes';

    return `
        <div class="p-2.5 rounded-xl hover:bg-slate-50 transition border border-transparent hover:border-gray-200 flex items-center justify-between gap-3 cursor-pointer" onclick="window.selectProductToLink('${product.id}')">
            <div class="flex items-center gap-3 min-w-0">
                <img src="${img}" class="w-10 h-10 object-contain rounded-lg bg-white border border-gray-200 p-1 shrink-0">
                <div class="min-w-0">
                    <p class="font-black text-xs uppercase text-brand-black truncate">${product.name}</p>
                    <div class="flex items-center gap-2 mt-0.5">
                        <span class="text-[9px] font-mono text-gray-500 font-bold">${product.sku || 'Sin SKU'}</span>
                        <span class="text-[9px] text-gray-400 font-bold">|</span>
                        <span class="text-[9px] text-gray-500 font-bold">${variantsText}</span>
                        <span class="text-[9px] text-gray-400 font-bold">|</span>
                        <span class="text-[9px] font-black ${totalStock > 0 ? 'text-emerald-600' : 'text-rose-500'}">Stock: ${totalStock}</span>
                    </div>
                </div>
            </div>
            <button type="button" class="px-2.5 py-1 bg-brand-cyan hover:bg-brand-cyan/90 text-brand-black font-black text-[9px] uppercase tracking-wider rounded-lg transition shadow-2xs shrink-0 cursor-pointer">
                Seleccionar
            </button>
        </div>
    `;
};

window.selectProductToLink = function(productId) {
    const product = (editProductsCache || []).find(p => p.id === productId);
    if (!product) return;

    window.linkModalState.selectedProduct = product;
    window.linkModalState.selectedVariantIndex = -1;

    const selectedContainer = getEl('link-selected-container');
    const selectedImg = getEl('link-selected-img');
    const selectedName = getEl('link-selected-name');
    const selectedSku = getEl('link-selected-sku');
    const variantWrapper = getEl('link-variant-selector-wrapper');
    const variantSelect = getEl('link-product-variant-select');
    const confirmBtn = getEl('btn-confirm-link-product');

    if (selectedContainer) selectedContainer.classList.remove('hidden');
    if (selectedImg) selectedImg.src = product.mainImage || product.image || '/img/placeholder-tech.webp';
    if (selectedName) selectedName.textContent = product.name;
    if (selectedSku) selectedSku.textContent = `SKU: ${product.sku || 'Sin SKU'}`;

    const combos = Array.isArray(product.combinations) ? product.combinations : [];
    if (combos.length > 0 && variantWrapper && variantSelect) {
        variantWrapper.classList.remove('hidden');
        variantSelect.innerHTML = combos.map((c, idx) => {
            const colorStr = c.color || '';
            const capStr = c.capacity || '';
            const labelParts = [colorStr, capStr].filter(Boolean).join(' - ') || `Variante ${idx + 1}`;
            const bBodega = c.branchStock?.bodega !== undefined ? c.branchStock.bodega : (Number(c.stock) || 0);
            const bFull = c.branchStock?.full !== undefined ? c.branchStock.full : 0;
            return `<option value="${idx}">${labelParts} | SKU: ${c.sku || 'S/N'} | Bodega: ${bBodega}, Full: ${bFull}</option>`;
        }).join('');

        window.linkModalState.selectedVariantIndex = 0;
        window.updateSelectedVariantPreview();
    } else if (variantWrapper) {
        variantWrapper.classList.add('hidden');
    }

    if (confirmBtn) {
        confirmBtn.disabled = false;
        confirmBtn.className = 'px-5 py-2.5 rounded-xl bg-brand-cyan hover:bg-brand-cyan/90 text-brand-black font-black text-xs uppercase tracking-wider transition shadow-md flex items-center gap-2 cursor-pointer active:scale-95';
    }
};

window.updateSelectedVariantPreview = function() {
    const product = window.linkModalState.selectedProduct;
    if (!product) return;

    const variantSelect = getEl('link-product-variant-select');
    const selectedSku = getEl('link-selected-sku');

    if (variantSelect && product.combinations) {
        const vIdx = parseInt(variantSelect.value, 10);
        window.linkModalState.selectedVariantIndex = isNaN(vIdx) ? -1 : vIdx;
        const combo = product.combinations[vIdx];
        if (combo && selectedSku) {
            selectedSku.textContent = `SKU Variante: ${combo.sku || product.sku || 'Sin SKU'}`;
        }
    }
};

window.clearSelectedProductToLink = function() {
    window.linkModalState.selectedProduct = null;
    window.linkModalState.selectedVariantIndex = -1;

    const selectedContainer = getEl('link-selected-container');
    const confirmBtn = getEl('btn-confirm-link-product');

    if (selectedContainer) selectedContainer.classList.add('hidden');
    if (confirmBtn) {
        confirmBtn.disabled = true;
        confirmBtn.className = 'px-5 py-2.5 rounded-xl bg-gray-300 text-gray-500 font-black text-xs uppercase tracking-wider transition shadow-sm flex items-center gap-2 cursor-not-allowed';
    }
};

window.confirmLinkProduct = async function() {
    const state = window.linkModalState;
    if (!state.orderId || state.itemIndex === null || !state.selectedProduct) {
        alert("Selecciona un producto del catalogo local antes de continuar.");
        return;
    }

    const confirmBtn = getEl('btn-confirm-link-product');
    if (confirmBtn) {
        confirmBtn.disabled = true;
        confirmBtn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin"></i> Guardando Enlace...';
    }

    let stockDeductedInThisAttempt = false;
    let qty = 0;
    let product = null;
    let targetColor = "";
    let targetCapacity = "";
    let selectedBranch = 'bodega';

    try {
        const orderRef = doc(db, "orders", state.orderId);
        const orderSnap = await getDoc(orderRef);
        if (!orderSnap.exists()) throw new Error("La orden no existe en la base de datos.");

        const orderData = orderSnap.data();
        const items = orderData.items || [];
        if (!items[state.itemIndex]) throw new Error("El item seleccionado no existe en la orden.");

        product = state.selectedProduct;
        const combos = Array.isArray(product.combinations) ? product.combinations : [];
        const combo = state.selectedVariantIndex >= 0 && combos[state.selectedVariantIndex] ? combos[state.selectedVariantIndex] : null;

        const branchSelectEl = getEl('link-product-branch-select');
        const deductCheckboxEl = getEl('link-product-deduct-stock');
        selectedBranch = branchSelectEl ? branchSelectEl.value : 'bodega';
        const shouldDeduct = deductCheckboxEl ? deductCheckboxEl.checked : true;

        const currentItem = items[state.itemIndex];
        qty = Number(currentItem.quantity) || 1;
        const targetSku = (combo && combo.sku) ? String(combo.sku) : (product.sku ? String(product.sku) : "");
        targetColor = (combo && combo.color) ? String(combo.color) : (currentItem.color || "");
        targetCapacity = (combo && combo.capacity) ? String(combo.capacity) : (currentItem.capacity || "");
        const targetImage = product.mainImage || product.image || currentItem.image || "";

        const orderCreatedAt = orderData.createdAt?.toDate ? orderData.createdAt.toDate() : (orderData.createdAt?.seconds ? new Date(orderData.createdAt.seconds * 1000) : new Date(orderData.createdAt || 0));
        const isPreAudit = Boolean(orderData.isHistoricalPreAudit) || (orderCreatedAt > 0 && orderCreatedAt <= new Date('2026-10-30T23:28:30.000Z'));
        const isAlreadyDeducted = isPreAudit || Boolean(currentItem.stockDeducted) || (Boolean(orderData.isStockDeducted) && Boolean(currentItem.isLinkedToCatalog));
        const effectivelyShouldDeduct = !isPreAudit && shouldDeduct && !isAlreadyDeducted;

        // Si se solicito descontar inventario y el item NO habia sido descontado antes, invocar adjustStock
        if (effectivelyShouldDeduct) {
            try {
                await adjustStock(
                    product.id,
                    -qty,
                    targetColor || null,
                    targetCapacity || null,
                    'ENLACE_PEDIDO_ML',
                    `Enlace manual de producto en orden #${state.orderId} (-${qty} un en ${selectedBranch})`,
                    selectedBranch
                );
                stockDeductedInThisAttempt = true;
            } catch(stkErr) {
                console.error("Error al descontar stock en adjustStock:", stkErr);
                alert(`Advertencia al descontar inventario: ${stkErr.message || stkErr}. El enlace continuara guardandose.`);
            }
        }

        // Actualizar datos del item en la orden (Usar fecha ISO para evitar error de serverTimestamp dentro de arrays)
        items[state.itemIndex] = {
            ...currentItem,
            id: product.id,
            name: product.name || currentItem.name,
            originalTitle: currentItem.originalTitle || currentItem.name || currentItem.title || "",
            sku: targetSku,
            color: targetColor,
            capacity: targetCapacity,
            image: targetImage,
            mainImage: targetImage,
            thumbnail: targetImage,
            isLinkedToCatalog: true,
            stockDeducted: stockDeductedInThisAttempt || Boolean(currentItem.stockDeducted),
            linkedAt: new Date().toISOString(),
            linkedBy: auth.currentUser?.email || 'admin',
            linkedBranch: selectedBranch
        };

        const orderNowHasDeductedStock = isPreAudit
            ? false
            : (stockDeductedInThisAttempt || Boolean(orderData.isStockDeducted) || items.some(it => it.stockDeducted === true));

        await updateDoc(orderRef, {
            items: items,
            isStockDeducted: orderNowHasDeductedStock,
            isHistoricalPreAudit: isPreAudit ? true : Boolean(orderData.isHistoricalPreAudit),
            stockDeductionSkipped: isPreAudit ? "Orden previa al corte de inventario (30 de octubre de 2026). No descuenta stock fisico." : (orderData.stockDeductionSkipped || null),
            updatedAt: serverTimestamp()
        });

        window.closeLinkProductModal();

        if (typeof showActionToast === 'function') {
            showActionToast(`Producto enlazado exitosamente a "${product.name}" (SKU: ${targetSku || 'N/A'})`, 'success', 4000);
        } else {
            alert(`Producto enlazado exitosamente a "${product.name}" (SKU: ${targetSku || 'N/A'})`);
        }

        // Refrescar el detalle de la orden activo
        await window.viewOrderDetail(state.orderId);

    } catch(err) {
        console.error("Error al confirmar enlace de producto:", err);

        // Si el stock fue descontado en este intento pero fallo guardar la orden, revertir para no descuadrar el inventario
        if (stockDeductedInThisAttempt && product && product.id && qty > 0) {
            try {
                console.warn(`Revirtiendo descuento de stock (${qty} un) en ${product.id} por fallo al actualizar orden...`);
                await adjustStock(
                    product.id,
                    qty,
                    targetColor || null,
                    targetCapacity || null,
                    'REVERSO_ERROR_ENLACE',
                    `Reverso de stock por fallo al guardar orden #${state.orderId} (+${qty} un)`,
                    selectedBranch
                );
            } catch(revErr) {
                console.error("Error al revertir stock:", revErr);
            }
        }

        alert(`Error al guardar el enlace: ${err.message || err}`);
        if (confirmBtn) {
            confirmBtn.disabled = false;
            confirmBtn.innerHTML = '<i class="fa-solid fa-link"></i> Guardar Enlace';
        }
    }
};