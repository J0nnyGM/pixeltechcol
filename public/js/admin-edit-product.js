import { auth, db, storage, doc, getDoc, updateDoc, collection, getDocs, addDoc, query, orderBy, limit, ref, uploadBytes, getDownloadURL, writeBatch, where, onSnapshot, runTransaction, serverTimestamp } from './firebase-init.js';
import { loadAdminSidebar } from './admin-ui.js';

loadAdminSidebar();

let initialLoadedStock = 0;
let initialMatrixStock = {};

const params = new URLSearchParams(window.location.search);
const productId = params.get('id');
const form = document.getElementById('main-form');
const btnUpdate = document.getElementById('btn-update');
const descriptionEditor = document.getElementById('p-description-editor');
const stockInput = document.getElementById('p-stock');
const priceInput = document.getElementById('p-price');
const stockLabel = document.getElementById('stock-label-type');

// Tipos de imagen permitidos
const VALID_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

// --- FORMATO DE MONEDA Y HELPER SKU ---
const getRawPrice = () => {
    const raw = priceInput.value.replace(/\D/g, ''); 
    return raw ? parseInt(raw) : 0;
};

priceInput.addEventListener('input', (e) => {
    const val = e.target.value.replace(/\D/g, '');
    if (val) {
        e.target.value = new Intl.NumberFormat('es-CO', { style: 'currency', currency: 'COP', maximumFractionDigits: 0 }).format(val);
    } else {
        e.target.value = '';
    }
});

function lockGlobalInputs() { 
    stockInput.readOnly = true;
    stockInput.classList.remove('text-brand-black', 'bg-gray-100', 'cursor-not-allowed');
    stockInput.classList.add('bg-gray-50', 'text-gray-500', 'cursor-default');
    if (stockLabel) stockLabel.innerHTML = "Stock Total <span class='text-[9px] text-gray-400 font-bold'>(Suma de combinaciones)</span>";
    const help = document.getElementById('stock-help-text');
    if (help) help.innerHTML = '<i class="fa-solid fa-calculator text-brand-cyan text-[9px]"></i> Calculado automáticamente según las cantidades en la tabla de abajo.';

    const skuInput = document.getElementById('p-sku');
    if(skuInput) {
        skuInput.readOnly = true;
        skuInput.classList.add('text-gray-300', 'cursor-not-allowed');
        skuInput.title = "Para productos con variantes, define el SKU en la tabla de abajo.";
    }
}

function unlockGlobalInputs() { 
    stockInput.readOnly = false;
    stockInput.classList.remove('bg-gray-100', 'bg-gray-50', 'text-gray-400', 'text-gray-500', 'cursor-not-allowed', 'cursor-default');
    stockInput.classList.add('text-brand-black');
    if (stockLabel) stockLabel.innerHTML = "Stock Total";
    const help = document.getElementById('stock-help-text');
    if (help) help.innerHTML = '<i class="fa-solid fa-pen text-brand-cyan text-[9px]"></i> Puedes modificar la cantidad disponible directamente.';

    const skuInput = document.getElementById('p-sku');
    if(skuInput) {
        skuInput.readOnly = false;
        skuInput.classList.remove('text-gray-300', 'cursor-not-allowed');
        skuInput.title = "";
    }
}

// --- ESTADO ---
let globalFiles = []; 
let definedColors = [];
let definedCaps = [];
let colorImagesMap = {};
let matrixData = {};
let cachedCategories = []; 

// --- COMPRESIÓN ---
const compressImage = async (file) => {
    if (!file.type.startsWith('image/')) return file;
    return new Promise((resolve, reject) => {
        const img = new Image();
        const reader = new FileReader();
        reader.onload = (e) => {
            img.src = e.target.result;
            img.onload = () => {
                const maxWidth = 1600; 
                const quality = 0.85;  
                let width = img.width;
                let height = img.height;
                if (width > maxWidth) {
                    height = Math.round((height * maxWidth) / width);
                    width = maxWidth;
                }
                const canvas = document.createElement('canvas');
                canvas.width = width;
                canvas.height = height;
                const ctx = canvas.getContext('2d');
                ctx.drawImage(img, 0, 0, width, height);
                canvas.toBlob((blob) => {
                    if (!blob) { reject(new Error('Error compress')); return; }
                    const newName = file.name.replace(/\.[^/.]+$/, "") + ".webp";
                    resolve(new File([blob], newName, { type: 'image/webp', lastModified: Date.now() }));
                }, 'image/webp', quality);
            };
            img.onerror = (e) => reject(e);
        };
        reader.readAsDataURL(file);
    });
};

// --- 1. CARGA INICIAL ---
async function initEdit() {
    if (!productId) { window.location.href = 'products.html'; return; }

    try {
        const docSnap = await getDoc(doc(db, "products", productId));
        if (!docSnap.exists()) { window.location.href = 'products.html'; return; }

        const p = docSnap.data();

        // 1. Datos Básicos
        const initialPrice = p.price || 0;
        document.getElementById('p-name').value = p.name || '';
        document.getElementById('p-sku').value = p.sku || '';
        document.getElementById('p-brand').value = p.brand || '';
        document.getElementById('p-price').value = new Intl.NumberFormat('es-CO', { style: 'currency', currency: 'COP', maximumFractionDigits: 0 }).format(initialPrice);
        document.getElementById('p-stock').value = p.stock || 0;
        initialLoadedStock = Number(p.stock) || 0;
        document.getElementById('p-status').value = p.status || 'active';
        
        // 2. Categoría
        document.getElementById('p-category').value = p.category || '';
        let subInput = document.getElementById('p-subcategory');
        if(!subInput) {
            subInput = document.createElement('input');
            subInput.type = 'hidden';
            subInput.id = 'p-subcategory';
            document.querySelector('.admin-input-group.relative').appendChild(subInput);
        }
        subInput.value = p.subcategory || '';
        document.getElementById('cat-search').value = p.subcategory ? `${p.subcategory} (${p.category})` : p.category;

        // 3. Garantía
        if(p.warranty) {
            document.getElementById('p-warranty-time').value = p.warranty.time || '';
            document.getElementById('p-warranty-unit').value = p.warranty.unit || 'months';
        }

        document.getElementById('product-id-display').textContent = `ID: ${productId}`;
        descriptionEditor.innerHTML = p.description || '';

        // 4. Imágenes Globales
        globalFiles = [];
        if (p.images && Array.isArray(p.images) && p.images.length > 0) {
            globalFiles = p.images.map(url => ({ id: Math.random().toString(36).substr(2,9), type: 'url', content: url }));
        } else if (p.mainImage) {
            globalFiles.push({ id: Math.random().toString(36).substr(2,9), type: 'url', content: p.mainImage });
        }
        renderGlobalGallery();

        // 5. Variantes y Atributos (ESTRUCTURA SINCRONIZADA)
        definedColors = [];
        definedCaps = [];
        colorImagesMap = {};
        matrixData = {};

        if (p.definedColors && Array.isArray(p.definedColors)) definedColors = p.definedColors;
        if (p.definedCapacities && Array.isArray(p.definedCapacities)) definedCaps = p.definedCapacities;

        if (definedColors.length === 0 && p.variants && Array.isArray(p.variants)) {
            p.variants.forEach(v => {
                if (v.color && !definedColors.includes(v.color)) definedColors.push(v.color);
            });
        }
        if (definedCaps.length === 0 && p.capacities && Array.isArray(p.capacities)) {
            p.capacities.forEach(c => {
                const label = typeof c === 'object' ? c.label : c;
                if (label && !definedCaps.includes(label)) definedCaps.push(label);
            });
        }

        // B. Cargar Imágenes por Color
        if (p.colorImages) {
             Object.keys(p.colorImages).forEach(color => {
                 const urls = p.colorImages[color] || [];
                 colorImagesMap[color] = urls.map(url => ({
                     id: Math.random().toString(36).substr(2,9), type: 'url', content: url
                 }));
             });
        } else if (p.variants) {
             p.variants.forEach(v => {
                 if (v.color && v.images) {
                     colorImagesMap[v.color] = v.images.map(url => ({
                         id: Math.random().toString(36).substr(2,9), type: 'url', content: url
                     }));
                 }
             });
        }

        // C. Cargar Matriz (SKU y Stock por variante)
        if(p.combinations && Array.isArray(p.combinations)) {
            p.combinations.forEach(comb => {
                let key = '';
                if(comb.color && comb.capacity) key = `${comb.color}-${comb.capacity}`;
                else if(comb.color) key = comb.color;
                else if(comb.capacity) key = comb.capacity;
                
                if(key) {
                    matrixData[key] = { 
                        price: comb.price, 
                        stock: comb.stock, 
                        sku: comb.sku 
                    };
                    initialMatrixStock[key] = Number(comb.stock) || 0;
                }
            });
        }

        renderTags();
        renderColorUploaders();
        renderMatrix();
        loadProductHistory(); 

        document.getElementById('loader-view').classList.add('hidden');
        document.getElementById('edit-view').classList.remove('hidden');

    } catch (e) { 
        console.error("Error cargando producto:", e); 
        alert("Hubo un error cargando el producto. Revisa la consola.");
    }
}

// --- 2. GESTIÓN IMÁGENES ---
const pImagesInput = document.getElementById('p-images');
if (pImagesInput) {
    pImagesInput.onchange = (e) => {
        let hasInvalid = false;
        Array.from(e.target.files).forEach(file => {
            if (VALID_IMAGE_TYPES.includes(file.type)) {
                globalFiles.push({ id: Math.random().toString(36).substr(2,9), type: 'file', content: file });
            } else {
                hasInvalid = true;
            }
        });
        if (hasInvalid) alert("Algunos archivos fueron ignorados. Solo se permiten imágenes JPG, PNG o WEBP.");
        renderGlobalGallery();
        e.target.value = "";
    };
}

function renderGlobalGallery() {
    const container = document.getElementById('gallery-container');
    if(!container) return;
    container.innerHTML = "";
    if (globalFiles.length === 0) {
        container.innerHTML = `<div class="col-span-full text-center py-4 text-gray-300 text-xs italic">Sin imágenes globales</div>`;
        return;
    }
    globalFiles.forEach((item, index) => {
        const src = item.type === 'url' ? item.content : URL.createObjectURL(item.content);
        const div = document.createElement('div');
        div.className = "relative aspect-square rounded-2xl overflow-hidden border shadow-sm group bg-white";
        div.innerHTML = `<img src="${src}" class="w-full h-full object-cover">
            <div class="absolute inset-0 bg-brand-black/60 opacity-0 group-hover:opacity-100 transition flex flex-col items-center justify-center gap-2">
                <div class="flex gap-2">
                    <button type="button" onclick="moveGlobalImage(${index}, -1)" class="w-8 h-8 rounded-lg bg-white text-brand-black hover:bg-brand-cyan transition"><i class="fa-solid fa-arrow-left text-xs"></i></button>
                    <button type="button" onclick="moveGlobalImage(${index}, 1)" class="w-8 h-8 rounded-lg bg-white text-brand-black hover:bg-brand-cyan transition"><i class="fa-solid fa-arrow-right text-xs"></i></button>
                </div>
                <button type="button" onclick="removeGlobalImage('${item.id}')" class="text-[8px] font-black uppercase text-red-400 hover:text-red-200 transition">Eliminar</button>
            </div>
            <div class="absolute top-2 left-2 bg-brand-black/50 backdrop-blur-md text-white text-[7px] px-2 py-1 rounded-md font-bold uppercase pointer-events-none">
                 ${index === 0 ? 'PORTADA' : index + 1}
            </div>`;
        container.appendChild(div);
    });
}
window.moveGlobalImage = (index, direction) => {
    const newIdx = index + direction;
    if (newIdx < 0 || newIdx >= globalFiles.length) return;
    const temp = globalFiles[index];
    globalFiles[index] = globalFiles[newIdx];
    globalFiles[newIdx] = temp;
    renderGlobalGallery();
};
window.removeGlobalImage = (id) => { globalFiles = globalFiles.filter(i => i.id !== id); renderGlobalGallery(); };

// --- 3. ATRIBUTOS ---
document.getElementById('btn-add-color').onclick = () => {
    const input = document.getElementById('new-color-input');
    const val = input.value.trim();
    if(val && !definedColors.includes(val)) { definedColors.push(val); colorImagesMap[val] = []; renderTags(); renderColorUploaders(); renderMatrix(); input.value = ""; }
};
document.getElementById('btn-add-cap').onclick = () => {
    const input = document.getElementById('new-cap-input');
    const val = input.value.trim();
    if(val && !definedCaps.includes(val)) { definedCaps.push(val); renderTags(); renderMatrix(); input.value = ""; }
};
function renderTags() {
    document.getElementById('tags-colors').innerHTML = definedColors.map(c => `<span class="bg-brand-black text-white px-3 py-1 rounded-lg text-[10px] font-bold uppercase flex items-center gap-2">${c} <button type="button" onclick="removeAttr('color', '${c}')" class="hover:text-red-400">×</button></span>`).join('');
    document.getElementById('tags-caps').innerHTML = definedCaps.map(c => `<span class="bg-slate-200 text-gray-600 px-3 py-1 rounded-lg text-[10px] font-bold uppercase flex items-center gap-2">${c} <button type="button" onclick="removeAttr('cap', '${c}')" class="hover:text-red-500">×</button></span>`).join('');
}
window.removeAttr = (type, val) => {
    if(type === 'color') { definedColors = definedColors.filter(c => c !== val); delete colorImagesMap[val]; renderColorUploaders(); } else { definedCaps = definedCaps.filter(c => c !== val); }
    renderTags(); renderMatrix(); 
};

// --- 4. FOTOS COLOR ---
function renderColorUploaders() {
    const container = document.getElementById('color-uploaders-container');
    const section = document.getElementById('color-images-section');
    if(definedColors.length === 0) { section.classList.add('hidden'); return; }
    section.classList.remove('hidden');
    container.innerHTML = "";
    
    definedColors.forEach(color => {
        const div = document.createElement('div');
        div.className = "flex items-center gap-4 bg-slate-50 p-3 rounded-xl border border-gray-100";
        
        let imagesHTML = (colorImagesMap[color] || []).map((item, idx) => {
            const src = item.type === 'url' ? item.content : URL.createObjectURL(item.content);
            return `
                <div class="w-10 h-10 rounded-lg overflow-hidden border border-gray-200 bg-white relative group">
                    <img src="${src}" class="w-full h-full object-cover">
                    <button type="button" onclick="removeColorImage('${color}', ${idx})" 
                        class="absolute inset-0 bg-black/50 flex items-center justify-center opacity-0 group-hover:opacity-100 text-white transition">
                        <i class="fa-solid fa-xmark text-[10px]"></i>
                    </button>
                </div>`;
        }).join('');

        div.innerHTML = `
            <div class="w-24 shrink-0"><span class="text-xs font-bold text-brand-black">${color}</span></div>
            <div class="flex gap-2 flex-wrap flex-grow">${imagesHTML}</div>
            <label class="cursor-pointer bg-white border border-gray-200 text-brand-black px-3 py-2 rounded-lg text-[9px] font-black uppercase hover:bg-brand-cyan hover:border-brand-cyan transition">
                + Fotos <input type="file" multiple accept=".png, .jpg, .jpeg, .webp, image/png, image/jpeg, image/webp" class="hidden" onchange="addColorImages('${color}', this.files)">
            </label>`;
        container.appendChild(div);
    });
}

window.removeColorImage = (color, index) => {
    if (colorImagesMap[color]) {
        colorImagesMap[color].splice(index, 1);
        renderColorUploaders();
    }
};

window.addColorImages = (color, files) => { 
    if(!colorImagesMap[color]) colorImagesMap[color] = [];
    let hasInvalid = false;
    Array.from(files).forEach(file => {
        if (VALID_IMAGE_TYPES.includes(file.type)) {
            colorImagesMap[color].push({ id: Math.random().toString(36).substr(2,9), type: 'file', content: file });
        } else {
            hasInvalid = true;
        }
    });
    if (hasInvalid) alert("Formato inválido. Solo se admiten JPG, PNG y WEBP.");
    renderColorUploaders(); 
};

// --- 5. MATRIZ ---
function renderMatrix() {
    const tbody = document.getElementById('matrix-tbody');
    const globalSku = document.getElementById('p-sku').value.trim().toUpperCase();
    tbody.innerHTML = "";
    
    if(definedColors.length === 0 && definedCaps.length === 0) {
        tbody.innerHTML = `<tr><td colspan="4" class="p-8 text-center text-gray-300 text-xs">Producto Simple (Sin variantes)</td></tr>`;
        unlockGlobalInputs(); 
        recalcTotalStock();
        return;
    }

    lockGlobalInputs(); 

    let rows = [];
    if(definedColors.length > 0 && definedCaps.length > 0) definedColors.forEach(c => definedCaps.forEach(k => rows.push({ key: `${c}-${k}`, label: `${c} + ${k}`, color: c, cap: k })));
    else if(definedColors.length > 0) definedColors.forEach(c => rows.push({ key: c, label: c, color: c, cap: '' }));
    else if(definedCaps.length > 0) definedCaps.forEach(k => rows.push({ key: k, label: k, color: '', cap: k }));

    rows.forEach(row => {
        const defaultSku = `${globalSku}-${row.color ? row.color.substring(0,3) : ''}-${row.cap ? row.cap : ''}`.replace(/-+$/, '').toUpperCase();
        
        const prev = matrixData[row.key] || { 
            price: getRawPrice(), 
            stock: 0,
            sku: defaultSku 
        };
        matrixData[row.key] = prev;

        const tr = document.createElement('tr');
        tr.className = "border-b border-gray-50 hover:bg-slate-50 transition";
        tr.innerHTML = `
            <td class="p-4"><span class="font-black text-brand-black text-xs">${row.label}</span></td>
            <td class="p-4">
                <input type="text" value="${prev.sku || ''}" 
                onchange="updateMatrixData('${row.key}', 'sku', this.value)" 
                class="w-full bg-white border border-gray-200 rounded-lg p-2 text-xs font-bold text-gray-500 outline-none focus:border-brand-cyan focus:text-brand-black uppercase">
            </td>
            <td class="p-4"><input type="number" value="${prev.price}" onchange="updateMatrixData('${row.key}', 'price', this.value)" class="w-full bg-white border border-gray-200 rounded-lg p-2 text-xs font-bold text-brand-cyan outline-none focus:border-brand-cyan"></td>
            
            <td class="p-4">
                <input type="number" min="0" value="${prev.stock != null ? prev.stock : 0}" 
                oninput="updateMatrixData('${row.key}', 'stock', this.value)" 
                onchange="updateMatrixData('${row.key}', 'stock', this.value)" 
                class="w-full bg-white border border-gray-200 rounded-lg p-2 text-xs font-bold text-brand-black outline-none focus:border-brand-cyan"
                placeholder="0">
            </td>`;
        tbody.appendChild(tr);
    });
    recalcTotalStock();
}

window.updateMatrixData = (key, field, val) => { 
    if(!matrixData[key]) matrixData[key]={}; 
    if (field === 'sku') {
        matrixData[key][field] = val.toUpperCase();
    } else if (field === 'stock') {
        matrixData[key][field] = Math.max(0, parseInt(val) || 0);
        recalcTotalStock();
    } else {
        matrixData[key][field] = Number(val);
    }
};

function recalcTotalStock() {
    let total = 0;
    if (definedColors.length > 0 || definedCaps.length > 0) {
        const activeKeys = [];
        if(definedColors.length > 0 && definedCaps.length > 0) definedColors.forEach(c => definedCaps.forEach(k => activeKeys.push(`${c}-${k}`)));
        else if(definedColors.length > 0) definedColors.forEach(c => activeKeys.push(c));
        else if(definedCaps.length > 0) definedCaps.forEach(k => activeKeys.push(k));
        
        activeKeys.forEach(k => total += (matrixData[k]?.stock || 0));
        stockInput.value = total;
    }
}

// --- CATEGORÍAS ---
const catSearchInput = document.getElementById('cat-search');
const catResults = document.getElementById('cat-results');
const pCategoryHidden = document.getElementById('p-category');
let pSubCategoryHidden = document.getElementById('p-subcategory');

if(!pSubCategoryHidden) {
    pSubCategoryHidden = document.createElement('input');
    pSubCategoryHidden.type = 'hidden';
    pSubCategoryHidden.id = 'p-subcategory';
    document.querySelector('.admin-input-group.relative').appendChild(pSubCategoryHidden);
}

// --- CATEGORÍAS (SMART REAL-TIME CACHE) ---
const CATEGORIES_STORAGE_KEY = 'pixeltech_categories_smart_admin';
let isCategoriesListening = false;

function buildCachedCategoriesList(categoriesMap) {
    cachedCategories = [];
    const sortedCategories = Object.values(categoriesMap).sort((a, b) => (a.name || "").localeCompare(b.name || ""));
    
    sortedCategories.forEach(cat => {
        const catName = cat.name || "Sin Nombre";
        if (cat.subcategories && Array.isArray(cat.subcategories) && cat.subcategories.length > 0) {
            cat.subcategories.forEach(sub => {
                let subName = sub;
                if (typeof sub === 'object' && sub !== null) subName = sub.name || sub.label || "Subcategoría";
                cachedCategories.push({ category: catName, subcategory: subName, searchStr: `${subName} ${catName}`.toLowerCase() });
            });
        } else {
            cachedCategories.push({ category: catName, subcategory: null, searchStr: catName.toLowerCase() });
        }
    });
}

function initSmartCategories() {
    // 1. CARGA INICIAL INSTANTÁNEA (localStorage)
    const cachedRaw = localStorage.getItem(CATEGORIES_STORAGE_KEY);
    let lastSyncTime = 0;
    let categoriesMap = {};

    if (cachedRaw) {
        try {
            const parsed = JSON.parse(cachedRaw);
            if (parsed.map && parsed.lastSync) {
                categoriesMap = parsed.map;
                lastSyncTime = parsed.lastSync || 0;
                
                buildCachedCategoriesList(categoriesMap);
                console.log(`⚡ [Categories Cache] Cargadas ${Object.keys(categoriesMap).length} categorías de caché local.`);
            }
        } catch (e) {
            console.warn("Caché de categorías corrupto, reiniciando...");
        }
    }

    // 2. ESCUCHA ACTIVA EN TIEMRE REAL (Solo Deltas incrementales)
    if (isCategoriesListening) return;
    isCategoriesListening = true;

    const colRef = collection(db, "categories");
    let q;

    if (lastSyncTime === 0 || Object.keys(categoriesMap).length === 0) {
        q = query(colRef);
    } else {
        q = query(colRef, where("updatedAt", ">", new Date(lastSyncTime)));
    }

    onSnapshot(q, (snapshot) => {
        if (snapshot.empty) {
            if (lastSyncTime !== 0) console.log("✅ [Categories Cache] El caché de categorías está al día.");
            return;
        }

        let hasChanges = false;
        let maxTimestamp = lastSyncTime;

        snapshot.docChanges().forEach(change => {
            const data = change.doc.data();
            const id = change.doc.id;

            let docTime = 0;
            if (data.updatedAt) docTime = data.updatedAt.toDate ? data.updatedAt.toDate().getTime() : new Date(data.updatedAt).getTime();
            if (docTime > maxTimestamp) maxTimestamp = docTime;

            if (change.type === 'added' || change.type === 'modified') {
                categoriesMap[id] = { id, ...data };
                hasChanges = true;
            } else if (change.type === 'removed') {
                if (categoriesMap[id]) {
                    delete categoriesMap[id];
                    hasChanges = true;
                }
            }
        });

        if (hasChanges) {
            console.log(`🔥 [Categories Cache] Actualizando caché: ${snapshot.docChanges().length} cambios.`);
            
            buildCachedCategoriesList(categoriesMap);
            
            const stateToSave = {
                map: categoriesMap,
                lastSync: maxTimestamp || Date.now()
            };
            localStorage.setItem(CATEGORIES_STORAGE_KEY, JSON.stringify(stateToSave));
        }
    }, (error) => {
        console.error("Error en smart categories:", error);
    });
}

async function loadCategoriesToMemory() {
    initSmartCategories();
}

// Iniciar de inmediato en segundo plano para máxima velocidad
initSmartCategories();

if (catSearchInput) {
    catSearchInput.addEventListener('focus', loadCategoriesToMemory);
    catSearchInput.addEventListener('input', (e) => {
        const term = e.target.value.toLowerCase().trim();
        if (term.length < 1) { catResults.classList.add('hidden'); return; }
        const matches = cachedCategories.filter(item => item.searchStr.includes(term));
        catResults.innerHTML = '';
        if (matches.length === 0) catResults.innerHTML = `<div class="p-3 text-xs text-gray-400 text-center">No encontrado</div>`;
        else {
            matches.slice(0, 10).forEach(match => {
                const div = document.createElement('div');
                div.className = "p-4 hover:bg-brand-cyan/10 cursor-pointer text-xs font-bold rounded-xl flex justify-between items-center transition border-b border-gray-50 last:border-0";
                div.innerHTML = `<span class="text-brand-black">${match.subcategory || 'General'}</span><span class="text-[9px] text-gray-400 uppercase bg-gray-50 px-2 py-1 rounded-md border border-gray-100">${match.category}</span>`;
                div.onclick = () => { 
                    catSearchInput.value = match.subcategory ? `${match.subcategory} (${match.category})` : match.category;
                    pCategoryHidden.value = match.category; 
                    pSubCategoryHidden.value = match.subcategory || ''; 
                    catResults.classList.add('hidden'); 
                };
                catResults.appendChild(div);
            });
        }
        catResults.classList.remove('hidden');
    });
    document.addEventListener('click', (e) => {
        if (!catSearchInput.contains(e.target) && !catResults.contains(e.target)) catResults.classList.add('hidden');
    });
}

// --- GUARDAR ACTUALIZACIÓN ---
form.onsubmit = async (e) => {
    e.preventDefault();
    btnUpdate.disabled = true; 
    btnUpdate.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin mr-2"></i> ACTUALIZANDO...';

    try {
        const newGlobalFiles = globalFiles.filter(i => i.type === 'file');
        const oldGlobalUrls = globalFiles.filter(i => i.type === 'url').map(i => i.content);

        const optimizedGlobal = await Promise.all(newGlobalFiles.map(i => compressImage(i.content)));
        const uploadedGlobal = await Promise.all(optimizedGlobal.map(async (file) => {
            const refImg = ref(storage, `products/global/${Date.now()}_${file.name}`);
            await uploadBytes(refImg, file);
            return getDownloadURL(refImg);
        }));

        let uploadCursor = 0;
        const finalGlobalUrls = globalFiles.map(item => {
            if (item.type === 'url') return item.content;
            else return uploadedGlobal[uploadCursor++];
        });

        const colorUrlsMap = {};
        const colorUploadPromises = [];

        for (const color of definedColors) {
            const files = colorImagesMap[color] || [];
            const newColorFiles = files.filter(i => i.type === 'file');
            const oldColorUrls = files.filter(i => i.type === 'url').map(i => i.content);

            if (newColorFiles.length > 0) {
                const p = (async () => {
                    const optimized = await Promise.all(newColorFiles.map(i => compressImage(i.content)));
                    const uploaded = await Promise.all(optimized.map(async (file) => {
                        const refImg = ref(storage, `products/variants/${Date.now()}_${color}_${file.name}`);
                        await uploadBytes(refImg, file);
                        return getDownloadURL(refImg);
                    }));
                    let cCursor = 0;
                    colorUrlsMap[color] = files.map(item => {
                        if (item.type === 'url') return item.content;
                        else return uploaded[cCursor++];
                    });
                })();
                colorUploadPromises.push(p);
            } else {
                colorUrlsMap[color] = oldColorUrls;
            }
        }
        await Promise.all(colorUploadPromises);

        // PREPARAR DATOS 
        const variants = definedColors.map(color => ({ 
            color: color, 
            images: colorUrlsMap[color] || [] 
        }));

        const capacities = definedCaps.map(cap => ({ label: cap, price: 0 }));

        const productRef = doc(db, "products", productId);
        const historyRef = doc(collection(db, "products", productId, "history"));

        const activeEntries = [];
        if (definedColors.length > 0 && definedCaps.length > 0) {
            definedColors.forEach(c => definedCaps.forEach(k => activeEntries.push({ key: `${c}-${k}`, color: c, cap: k })));
        } else if (definedColors.length > 0) {
            definedColors.forEach(c => activeEntries.push({ key: c, color: c, cap: null }));
        } else if (definedCaps.length > 0) {
            definedCaps.forEach(k => activeEntries.push({ key: k, color: null, cap: k }));
        }

        const formSku = document.getElementById('p-sku').value;
        const formSimpleStock = Math.max(0, Math.round(Number(stockInput.value) || 0));
        const simpleStockEdited = formSimpleStock !== Math.round(Number(initialLoadedStock) || 0);

        await runTransaction(db, async (tx) => {
            const liveSnap = await tx.get(productRef);
            if (!liveSnap.exists()) throw new Error("Producto no encontrado.");
            const liveData = liveSnap.data();
            const liveCombos = Array.isArray(liveData.combinations) ? liveData.combinations : [];

            const combinations = [];
            let minPrice = Infinity;
            let anyStockChanged = false;

            activeEntries.forEach(({ key, color, cap }) => {
                const data = matrixData[key];
                if (cap) {
                    const cIdx = capacities.findIndex(c => c.label === cap);
                    if (cIdx >= 0 && data?.price) capacities[cIdx].price = data.price;
                }

                const rowSku = data?.sku || `${formSku}-${color ? color.substring(0, 3) : ''}-${cap ? cap : ''}`.toUpperCase();

                // Buscar combinacion en vivo para preservar branchStock.full, costos y ventas concurrentes
                const liveComb = liveCombos.find(lc =>
                    String(lc.color || '').trim().toLowerCase() === String(color || '').trim().toLowerCase() &&
                    String(lc.capacity || '').trim().toLowerCase() === String(cap || '').trim().toLowerCase()
                );

                const formVarStock = Math.max(0, Math.round(Number(data?.stock) || 0));
                const hadInitial = Object.prototype.hasOwnProperty.call(initialMatrixStock, key);
                const varStockEdited = !hadInitial || (formVarStock !== Math.round(Number(initialMatrixStock[key]) || 0));

                let nextBranchStock;
                if (liveComb && !varStockEdited) {
                    // No se edito el stock de esta variante: preservar exactamente el stock vivo (ventas/traslados concurrentes)
                    const liveTotal = Math.max(0, Math.round(Number(liveComb.stock) || 0));
                    nextBranchStock = (liveComb.branchStock && typeof liveComb.branchStock === 'object')
                        ? { ...liveComb.branchStock }
                        : { bodega: liveTotal, full: 0 };
                    if (nextBranchStock.bodega === undefined) nextBranchStock.bodega = 0;
                    if (nextBranchStock.full === undefined) nextBranchStock.full = 0;
                    if ((Number(nextBranchStock.bodega) + Number(nextBranchStock.full)) === 0 && liveTotal > 0) {
                        nextBranchStock.bodega = liveTotal;
                    }
                } else {
                    // Usuario edito el stock de esta variante: preservar branchStock.full y ventas concurrentes
                    const liveFull = Math.max(0, Math.round(Number(liveComb?.branchStock?.full) || 0));
                    const extraBranches = {};
                    if (liveComb?.branchStock && typeof liveComb.branchStock === 'object') {
                        Object.entries(liveComb.branchStock).forEach(([k, v]) => {
                            if (k !== 'bodega' && k !== 'full') extraBranches[k] = Math.max(0, Math.round(Number(v) || 0));
                        });
                    }
                    const otherSum = liveFull + Object.values(extraBranches).reduce((a, b) => a + b, 0);
                    const initialVarTotal = hadInitial ? Math.round(Number(initialMatrixStock[key]) || 0) : 0;
                    const liveVarTotal = liveComb ? Math.max(0, Math.round(Number(liveComb.stock) || 0)) : 0;
                    const liveBodega = (liveComb?.branchStock && liveComb.branchStock.bodega !== undefined)
                        ? Math.max(0, Math.round(Number(liveComb.branchStock.bodega) || 0))
                        : Math.max(0, liveVarTotal - otherSum);

                    let nextBodega;
                    if (liveComb && hadInitial && liveVarTotal !== initialVarTotal) {
                        // Hubo una venta/movimiento mientras el formulario estaba abierto: aplicar el delta del usuario sobre el stock vivo
                        const userDelta = formVarStock - initialVarTotal;
                        nextBodega = Math.max(0, liveBodega + userDelta);
                    } else {
                        nextBodega = Math.max(0, formVarStock - otherSum);
                    }
                    nextBranchStock = { ...extraBranches, bodega: nextBodega, full: liveFull };
                    anyStockChanged = true;
                }

                const nextVarStock = Object.values(nextBranchStock).reduce((a, b) => a + (Number(b) || 0), 0);

                combinations.push({
                    ...(liveComb || {}),
                    color: color,
                    capacity: cap,
                    price: data?.price || 0,
                    stock: nextVarStock,
                    branchStock: nextBranchStock,
                    sku: rowSku
                });
                if ((data?.price || 0) < minPrice) minPrice = data?.price;
            });

            const isSimple = combinations.length === 0;
            const finalPrice = isSimple ? getRawPrice() : (Number.isFinite(minPrice) ? minPrice : getRawPrice());

            let finalBranchStock = { bodega: 0, full: 0 };
            let finalStock = 0;

            if (isSimple) {
                const liveTotal = Math.max(0, Math.round(Number(liveData.stock) || 0));
                const liveBS = (liveData.branchStock && typeof liveData.branchStock === 'object')
                    ? { ...liveData.branchStock }
                    : { bodega: liveTotal, full: 0 };
                if (liveBS.bodega === undefined) liveBS.bodega = 0;
                if (liveBS.full === undefined) liveBS.full = 0;
                if ((Number(liveBS.bodega) + Number(liveBS.full)) === 0 && liveTotal > 0) liveBS.bodega = liveTotal;

                if (!simpleStockEdited) {
                    finalBranchStock = liveBS;
                } else {
                    const liveFull = Math.max(0, Math.round(Number(liveBS.full) || 0));
                    const extraSum = Object.entries(liveBS)
                        .filter(([k]) => k !== 'bodega' && k !== 'full')
                        .reduce((a, [, v]) => a + Math.max(0, Math.round(Number(v) || 0)), 0);
                    const initialSimpleTotal = Math.round(Number(initialLoadedStock) || 0);
                    const liveBodega = Math.max(0, Math.round(Number(liveBS.bodega) || 0));
                    const nextBodega = (liveTotal !== initialSimpleTotal)
                        ? Math.max(0, liveBodega + (formSimpleStock - initialSimpleTotal))
                        : Math.max(0, formSimpleStock - liveFull - extraSum);
                    finalBranchStock = { ...liveBS, bodega: nextBodega, full: liveFull };
                    anyStockChanged = true;
                }
                finalStock = Object.values(finalBranchStock).reduce((a, b) => a + (Number(b) || 0), 0);
            } else {
                combinations.forEach(c => {
                    Object.keys(c.branchStock || {}).forEach(bId => {
                        finalBranchStock[bId] = (finalBranchStock[bId] || 0) + (Number(c.branchStock[bId]) || 0);
                    });
                });
                finalStock = Object.values(finalBranchStock).reduce((a, b) => a + (Number(b) || 0), 0);
            }

            const updateData = {
                name: document.getElementById('p-name').value,
                sku: formSku,
                brand: document.getElementById('p-brand').value,
                category: pCategoryHidden.value || document.getElementById('p-category').value,
                subcategory: document.getElementById('p-subcategory').value,
                status: document.getElementById('p-status').value,
                description: descriptionEditor.innerHTML,
                updatedAt: serverTimestamp(),
                price: finalPrice,
                stock: finalStock,
                branchStock: finalBranchStock,
                warranty: {
                    time: Number(document.getElementById('p-warranty-time').value) || 0,
                    unit: document.getElementById('p-warranty-unit').value
                },
                isSimple: isSimple,
                combinations: combinations,
                hasVariants: definedColors.length > 0,
                hasCapacities: definedCaps.length > 0,
                variants: variants,
                capacities: capacities,
                definedColors: definedColors,
                definedCapacities: definedCaps,
                images: finalGlobalUrls,
                colorImages: colorUrlsMap,
                mainImage: finalGlobalUrls[0] || (Object.values(colorUrlsMap)[0] && Object.values(colorUrlsMap)[0][0]) || ''
            };

            if (anyStockChanged) {
                updateData.lastStockChangeReason = 'AJUSTE_MANUAL';
                updateData.lastStockChangeDetails = `Modificacion manual en edicion de producto (${finalStock} uds)`;
            }

            tx.update(productRef, updateData);
            tx.set(historyRef, {
                adminEmail: auth.currentUser.email,
                action: anyStockChanged ? 'Edicion de Producto/Stock' : 'Edicion de Producto (sin cambio de stock)',
                timestamp: new Date()
            });
        });

        alert("Producto actualizado correctamente.");
        window.location.href = "products.html";

    } catch (err) { 
        console.error(err);
        alert("Error: " + err.message); 
        btnUpdate.disabled = false; 
        btnUpdate.innerHTML = "Actualizar Cambios";
    }
};

async function loadProductHistory() {
    const container = document.getElementById('history-container');
    const q = query(collection(db, "products", productId, "history"), orderBy("timestamp", "desc"), limit(5));
    const snap = await getDocs(q);
    if (!snap.empty) {
        container.innerHTML = "";
        snap.forEach(d => {
            const log = d.data();
            container.innerHTML += `
                <div class="flex items-center gap-4 p-4 rounded-2xl bg-slate-50 border border-gray-50">
                    <div class="flex-grow">
                        <p class="text-[10px] font-black uppercase">${log.adminEmail}</p>
                        <p class="text-[9px] text-gray-400 font-bold">${log.timestamp?.toDate().toLocaleString()} — ${log.action}</p>
                    </div>
                </div>`;
        });
    }
}

window.formatDoc = (cmd, value = null) => { document.execCommand(cmd, false, value); descriptionEditor.focus(); };

initEdit();