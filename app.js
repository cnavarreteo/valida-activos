const DB_NAME = 'ActivosOfflineDB_v7';
const DB_VERSION = 1;
const STORE_MAESTRA = 'base_maestra';
const STORE_CUSTODIOS = 'catalogo_custodios';
const STORE_CAPTURAS = 'capturas_sitio';

let db = null;
let totalMaestraCount = 0;
let registros = [];
let activoActualSistema = null;
let ultimoCodigoLeidoRaw = '';
let html5QrCode = null;
let torchOn = false;
let burstCooldown = false;
let ultimoScanBurst = '';

// Referencias DOM
const form = document.getElementById('asset-form');
const inputCodigo = document.getElementById('codigo');
const inputDescripcion = document.getElementById('descripcion');
const inputUbicacion = document.getElementById('ubicacion');
const inputEstado = document.getElementById('estado');
const inputIdCustodio = document.getElementById('id_custodio');
const inputCustodio = document.getElementById('custodio');
const inputObservacion = document.getElementById('observacion');
const chkFijarSitio = document.getElementById('fijar-sitio');
const chkModoRafaga = document.getElementById('modo-rafaga');
const modoDesc = document.getElementById('modo-desc');
const burstOverlay = document.getElementById('burst-overlay');
const custodioFeedback = document.getElementById('custodio-feedback');
const ubicacionProgress = document.getElementById('ubicacion-progress');

const banner = document.getElementById('validation-banner');
const sysBox = document.getElementById('system-data-box');
const badgeMaestra = document.getElementById('badge-maestra');
const maestraStats = document.getElementById('maestra-stats');
const loadingProgress = document.getElementById('loading-progress');
const tbody = document.getElementById('records-body');
const countSpan = document.getElementById('count');
const searchInput = document.getElementById('search');

// Registrar Service Worker
if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
        navigator.serviceWorker.register('./sw.js').catch(() => {});
    });
}

// Síntesis de sonido (pitidos diferenciados sin archivos externos)
let audioCtx = null;
function playBeep(tipo = 'ok') {
    try {
        if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
        if (audioCtx.state === 'suspended') audioCtx.resume();

        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.connect(gain);
        gain.connect(audioCtx.destination);

        if (tipo === 'ok') {
            // Pitido agudo limpio (activo encontrado y guardado)
            osc.type = 'sine';
            osc.frequency.setValueAtTime(1046.5, audioCtx.currentTime); // Do6
            gain.gain.setValueAtTime(0.18, audioCtx.currentTime);
            osc.start();
            osc.stop(audioCtx.currentTime + 0.14);
        } else if (tipo === 'warn') {
            // Doble tono grave (no encontrado en base / sobrante)
            osc.type = 'triangle';
            osc.frequency.setValueAtTime(320, audioCtx.currentTime);
            osc.frequency.setValueAtTime(240, audioCtx.currentTime + 0.14);
            gain.gain.setValueAtTime(0.22, audioCtx.currentTime);
            osc.start();
            osc.stop(audioCtx.currentTime + 0.30);
        } else if (tipo === 'dup') {
            // Tono suave corto (duplicado ignorado)
            osc.type = 'sine';
            osc.frequency.setValueAtTime(520, audioCtx.currentTime);
            gain.gain.setValueAtTime(0.08, audioCtx.currentTime);
            osc.start();
            osc.stop(audioCtx.currentTime + 0.08);
        }
    } catch (e) {}
}

// Normalizar código quitando ceros iniciales tanto en numéricos ("0000052375" -> "52375")
// como en alfanuméricos con prefijo ("BQT00051402" -> "BQT51402", "C00123" -> "C123")
function normalizarSinCeros(val) {
    const clean = String(val || '').trim().toUpperCase();
    if (!clean) return '';
    if (/^\d+$/.test(clean)) {
        return clean.replace(/^0+/, '') || '0';
    }
    const matchPrefijo = clean.match(/^([A-Z-]+)0+(\d+)$/);
    if (matchPrefijo) {
        return matchPrefijo[1] + matchPrefijo[2];
    }
    return clean;
}

// Actualizar etiqueta descriptiva al cambiar entre Modo Manual y Modo Ráfaga
chkModoRafaga.addEventListener('change', () => {
    if (chkModoRafaga.checked) {
        modoDesc.innerHTML = 'Modo actual: <strong>⚡ RÁFAGA</strong> (la cámara sigue abierta, guarda automático al leer y suena pitido).';
        if (!chkFijarSitio.checked && (inputUbicacion.value.trim() || inputCustodio.value.trim())) {
            chkFijarSitio.checked = true;
            showToast('📌 Ubicación y custodio fijados para Modo Ráfaga');
        }
    } else {
        modoDesc.innerHTML = 'Modo actual: <strong>Manual</strong> (escanea un código, detiene cámara y valida cada dato antes de guardar).';
        burstOverlay.classList.add('hidden');
    }
});

// Inicializar IndexedDB v7 con índices para Código Actual, Cod. Anterior y Ubicación
function initDB() {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, DB_VERSION);

        request.onupgradeneeded = (e) => {
            const database = e.target.result;
            if (!database.objectStoreNames.contains(STORE_MAESTRA)) {
                const store = database.createObjectStore(STORE_MAESTRA, { keyPath: 'codKey' });
                store.createIndex('idx_sin_ceros', 'codSinCeros', { unique: false });
                store.createIndex('idx_cod_ant', 'codAntKey', { unique: false });
                store.createIndex('idx_cod_ant_sin_ceros', 'codAntSinCeros', { unique: false });
                store.createIndex('idx_ubicacion', 'ubicacionNorm', { unique: false });
            }
            if (!database.objectStoreNames.contains(STORE_CUSTODIOS)) {
                const cStore = database.createObjectStore(STORE_CUSTODIOS, { keyPath: 'idKey' });
                cStore.createIndex('idx_id_sin_ceros', 'idSinCeros', { unique: false });
            }
            if (!database.objectStoreNames.contains(STORE_CAPTURAS)) {
                database.createObjectStore(STORE_CAPTURAS, { keyPath: 'id' });
            }
        };

        request.onsuccess = (e) => {
            db = e.target.result;
            resolve(db);
        };

        request.onerror = (e) => {
            reject(e.target.error);
        };
    });
}

function contarMaestraDB() {
    return new Promise((resolve) => {
        const tx = db.transaction(STORE_MAESTRA, 'readonly');
        const req = tx.objectStore(STORE_MAESTRA).count();
        req.onsuccess = () => resolve(req.result || 0);
        req.onerror = () => resolve(0);
    });
}

function contarCustodiosDB() {
    return new Promise((resolve) => {
        const tx = db.transaction(STORE_CUSTODIOS, 'readonly');
        const req = tx.objectStore(STORE_CUSTODIOS).count();
        req.onsuccess = () => resolve(req.result || 0);
        req.onerror = () => resolve(0);
    });
}

function contarPorUbicacionSistemaDB(ubicacionTexto) {
    return new Promise((resolve) => {
        const norm = String(ubicacionTexto || '').trim().toLowerCase();
        if (!norm || !db) { resolve(0); return; }
        const tx = db.transaction(STORE_MAESTRA, 'readonly');
        const store = tx.objectStore(STORE_MAESTRA);
        if (!store.indexNames.contains('idx_ubicacion')) { resolve(0); return; }
        const req = store.index('idx_ubicacion').count(norm);
        req.onsuccess = () => resolve(req.result || 0);
        req.onerror = () => resolve(0);
    });
}

function guardarLoteMaestraYCustodiosDB(listaActivos, listaCustodios) {
    return new Promise((resolve, reject) => {
        const tx = db.transaction([STORE_MAESTRA, STORE_CUSTODIOS], 'readwrite');
        const storeActivos = tx.objectStore(STORE_MAESTRA);
        const storeCustodios = tx.objectStore(STORE_CUSTODIOS);

        storeActivos.clear();
        storeCustodios.clear();

        for (let i = 0; i < listaActivos.length; i++) {
            storeActivos.put(listaActivos[i]);
        }
        for (let j = 0; j < listaCustodios.length; j++) {
            storeCustodios.put(listaCustodios[j]);
        }

        tx.oncomplete = () => resolve();
        tx.onerror = (e) => reject(e.target.error);
    });
}

function guardarCustodioCatalogoDB(idRaw, nombreRaw) {
    return new Promise((resolve) => {
        const idClean = String(idRaw || '').trim();
        const nombreClean = String(nombreRaw || '').trim();
        if (!idClean || !nombreClean) { resolve(); return; }

        const tx = db.transaction(STORE_CUSTODIOS, 'readwrite');
        tx.objectStore(STORE_CUSTODIOS).put({
            idKey: idClean.toUpperCase(),
            idSinCeros: normalizarSinCeros(idClean),
            id_custodio: idClean,
            custodio: nombreClean
        });
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
    });
}

// Búsqueda multicapa:
// 1. Código actual exacto -> 2. Código actual sin ceros -> 3. Cod. Anterior exacto (BQT/C) -> 4. Cod. Anterior sin ceros
function buscarActivoDB(codInput) {
    return new Promise((resolve) => {
        const codUpper = String(codInput || '').trim().toUpperCase();
        if (!codUpper) { resolve(null); return; }

        const sinCeros = normalizarSinCeros(codUpper);
        const tx = db.transaction(STORE_MAESTRA, 'readonly');
        const store = tx.objectStore(STORE_MAESTRA);

        // Paso 1: Código actual exacto
        const req1 = store.get(codUpper);
        req1.onsuccess = () => {
            if (req1.result) {
                resolve({ activo: req1.result, matchType: 'actual' });
                return;
            }
            // Paso 2: Código actual sin ceros iniciales
            const req2 = store.index('idx_sin_ceros').get(sinCeros);
            req2.onsuccess = () => {
                if (req2.result) {
                    resolve({ activo: req2.result, matchType: 'actual' });
                    return;
                }
                // Paso 3: Código anterior exacto (ej: BQT00051402 o C12345)
                const req3 = store.index('idx_cod_ant').get(codUpper);
                req3.onsuccess = () => {
                    if (req3.result) {
                        resolve({ activo: req3.result, matchType: 'anterior' });
                        return;
                    }
                    // Paso 4: Código anterior sin ceros iniciales (ej: BQT51402 -> BQT00051402)
                    const req4 = store.index('idx_cod_ant_sin_ceros').get(sinCeros);
                    req4.onsuccess = () => {
                        if (req4.result) {
                            resolve({ activo: req4.result, matchType: 'anterior' });
                        } else {
                            resolve(null);
                        }
                    };
                    req4.onerror = () => resolve(null);
                };
                req3.onerror = () => resolve(null);
            };
            req2.onerror = () => resolve(null);
        };
        req1.onerror = () => resolve(null);
    });
}

function buscarCustodioDB(idInput) {
    return new Promise((resolve) => {
        const idUpper = String(idInput || '').trim().toUpperCase();
        if (!idUpper) { resolve(null); return; }

        const tx = db.transaction(STORE_CUSTODIOS, 'readonly');
        const store = tx.objectStore(STORE_CUSTODIOS);

        const reqExacto = store.get(idUpper);
        reqExacto.onsuccess = () => {
            if (reqExacto.result) {
                resolve(reqExacto.result);
                return;
            }
            const sinCeros = normalizarSinCeros(idUpper);
            if (store.indexNames.contains('idx_id_sin_ceros')) {
                const reqIndex = store.index('idx_id_sin_ceros').get(sinCeros);
                reqIndex.onsuccess = () => resolve(reqIndex.result || null);
                reqIndex.onerror = () => resolve(null);
            } else {
                resolve(null);
            }
        };
        reqExacto.onerror = () => resolve(null);
    });
}

function cargarCapturasDB() {
    return new Promise((resolve) => {
        const tx = db.transaction(STORE_CAPTURAS, 'readonly');
        const req = tx.objectStore(STORE_CAPTURAS).getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => resolve([]);
    });
}

function guardarCapturaDB(item) {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_CAPTURAS, 'readwrite');
        tx.objectStore(STORE_CAPTURAS).put(item);
        tx.oncomplete = () => resolve();
        tx.onerror = (e) => reject(e.target.error);
    });
}

function eliminarCapturaDB(id) {
    return new Promise((resolve) => {
        const tx = db.transaction(STORE_CAPTURAS, 'readwrite');
        tx.objectStore(STORE_CAPTURAS).delete(id);
        tx.oncomplete = () => resolve();
    });
}

function limpiarStoreDB(storeName) {
    return new Promise((resolve) => {
        const tx = db.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).clear();
        tx.oncomplete = () => resolve();
    });
}

async function actualizarEstadoMaestra() {
    totalMaestraCount = await contarMaestraDB();
    const totalCust = await contarCustodiosDB();
    if (totalMaestraCount > 0) {
        badgeMaestra.textContent = `Base: ${totalMaestraCount.toLocaleString()} activos`;
        badgeMaestra.className = 'badge ok';
        maestraStats.textContent = `✅ IndexedDB: ${totalMaestraCount.toLocaleString()} activos (código actual + anterior) y ${totalCust.toLocaleString()} custodios.`;
        maestraStats.classList.remove('hidden');
    } else {
        badgeMaestra.textContent = 'Sin Base Maestra';
        badgeMaestra.className = 'badge warning';
        maestraStats.classList.add('hidden');
    }
}

async function actualizarProgresoUbicacion() {
    const ubicActual = inputUbicacion.value.trim();
    if (!ubicActual || totalMaestraCount === 0) {
        ubicacionProgress.classList.add('hidden');
        return;
    }
    const totalEnSistema = await contarPorUbicacionSistemaDB(ubicActual);
    const verificadosEnSitio = registros.filter(r =>
        (r.ubicacion_sitio || '').trim().toLowerCase() === ubicActual.toLowerCase()
    ).length;

    if (totalEnSistema > 0 || verificadosEnSitio > 0) {
        ubicacionProgress.classList.remove('hidden');
        ubicacionProgress.innerHTML = `<span>📍 Avance en <strong>${escapeHtml(ubicActual)}</strong>:</span> <strong>${verificadosEnSitio} / ${totalEnSistema} activos del sistema</strong>`;
    } else {
        ubicacionProgress.classList.add('hidden');
    }
}

inputUbicacion.addEventListener('change', actualizarProgresoUbicacion);

document.getElementById('btn-toggle-base').addEventListener('click', (e) => {
    const panel = document.getElementById('base-panel');
    panel.classList.toggle('hidden');
    e.target.textContent = panel.classList.contains('hidden') ? 'Mostrar' : 'Ocultar';
});

document.getElementById('btn-clear-maestra').addEventListener('click', async () => {
    if (totalMaestraCount === 0) return;
    if (confirm('¿Vaciar la Base Maestra cargada en el teléfono? (Tus capturas verificadas NO se borrarán)')) {
        await limpiarStoreDB(STORE_MAESTRA);
        await limpiarStoreDB(STORE_CUSTODIOS);
        await actualizarEstadoMaestra();
        ubicacionProgress.classList.add('hidden');
        showToast('Base maestra eliminada');
    }
});

document.getElementById('btn-download-template').addEventListener('click', () => {
    const csv = '\uFEFFCodigo;Cod_Anterior;Descripcion;Ubicacion;ID_Custodio;Custodio\n0000052375;BQT00051402;Pupitre Universitario;Bloque D - Aula 201;1712345678;Juan Perez\n0000000015;C004512;CPU HP ProDesk 600;Bloque D - Lab 2;0923456789;Maria Lopez';
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'Plantilla_Base_Maestra.csv';
    a.click();
    URL.revokeObjectURL(url);
});

function parsearCSVNativo(texto) {
    const lineas = texto.replace(/^\uFEFF/, '').split(/\r?\n/);
    if (lineas.length < 2) return [];

    const primera = lineas[0];
    const sep = (primera.match(/;/g) || []).length >= (primera.match(/,/g) || []).length ? ';' : ',';

    const splitLine = (line) => {
        const res = [];
        let cur = '';
        let inQuotes = false;
        for (let i = 0; i < line.length; i++) {
            const ch = line[i];
            if (ch === '"') {
                if (inQuotes && line[i + 1] === '"') { cur += '"'; i++; }
                else { inQuotes = !inQuotes; }
            } else if (ch === sep && !inQuotes) {
                res.push(cur.trim());
                cur = '';
            } else {
                cur += ch;
            }
        }
        res.push(cur.trim());
        return res;
    };

    const headers = splitLine(lineas[0]);
    const rows = [];
    for (let i = 1; i < lineas.length; i++) {
        if (!lineas[i].trim()) continue;
        const vals = splitLine(lineas[i]);
        const obj = {};
        for (let j = 0; j < headers.length; j++) {
            obj[headers[j]] = vals[j] !== undefined ? vals[j] : '';
        }
        rows.push(obj);
    }
    return rows;
}

async function indexarFilasMaestra(rows) {
    if (!rows || rows.length === 0) {
        throw new Error('El archivo está vacío.');
    }

    const sampleKeys = Object.keys(rows[0]);
    const keyMap = {};
    sampleKeys.forEach(k => {
        const clean = String(k).toLowerCase()
            .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
            .replace(/[^a-z0-9]+/g, "_")
            .replace(/^_+|_+$/g, "");
        keyMap[clean] = k;
    });

    const colCod = keyMap['codigo'] || keyMap['codigo_barras'] || keyMap['codigo_activo'] || keyMap['activo'] || keyMap['cod'];
    if (!colCod) {
        throw new Error('No se encontró la columna "Codigo" o "Codigo_Barras" en la primera fila.');
    }

    // Detección flexible de "cod.anterior", "cod_anterior", "codigo_anterior", "codant"
    const colCodAnt = keyMap['cod_anterior'] || keyMap['codigo_anterior'] || keyMap['codanterior'] || keyMap['codigo_ant'] || keyMap['cod_ant'] || keyMap['anterior'];
    const colDesc = keyMap['descripcion'] || keyMap['descripcion_bien'] || keyMap['bien'] || keyMap['detalle'];
    const colUbic = keyMap['ubicacion'] || keyMap['ubicacion_fisica'] || keyMap['localizacion'] || keyMap['oficina'];
    const colIdCust = keyMap['id_custodio'] || keyMap['cedula'] || keyMap['cedula_custodio'] || keyMap['id'];
    const colCust = keyMap['custodio'] || keyMap['nombre_custodio'] || keyMap['responsable'];

    const mapaActivos = new Map();
    const mapaCustodios = new Map();

    for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        const codRaw = String(r[colCod] ?? '').trim();
        if (!codRaw) continue;

        const codAntRaw = colCodAnt ? String(r[colCodAnt] ?? '').trim() : '';
        const ubicRaw = colUbic ? String(r[colUbic] ?? '').trim() : '';
        const idCustRaw = colIdCust ? String(r[colIdCust] ?? '').trim() : '';
        const custRaw = colCust ? String(r[colCust] ?? '').trim() : '';

        const codUpper = codRaw.toUpperCase();
        const codAntUpper = codAntRaw.toUpperCase();

        mapaActivos.set(codUpper, {
            codKey: codUpper,
            codSinCeros: normalizarSinCeros(codUpper),
            codigo: codRaw,
            codAntKey: codAntUpper,
            codAntSinCeros: normalizarSinCeros(codAntUpper),
            cod_anterior: codAntRaw,
            descripcion: colDesc ? String(r[colDesc] ?? '').trim() : '',
            ubicacion: ubicRaw,
            ubicacionNorm: ubicRaw.toLowerCase(),
            id_custodio: idCustRaw,
            custodio: custRaw
        });

        if (idCustRaw && custRaw) {
            const idUpper = idCustRaw.toUpperCase();
            if (!mapaCustodios.has(idUpper)) {
                mapaCustodios.set(idUpper, {
                    idKey: idUpper,
                    idSinCeros: normalizarSinCeros(idUpper),
                    id_custodio: idCustRaw,
                    custodio: custRaw
                });
            }
        }
    }

    const listaActivos = Array.from(mapaActivos.values());
    const listaCustodios = Array.from(mapaCustodios.values());

    if (listaActivos.length === 0) {
        throw new Error('No se encontraron códigos válidos en la columna de código.');
    }

    await guardarLoteMaestraYCustodiosDB(listaActivos, listaCustodios);
    await actualizarEstadoMaestra();
    showToast(`✅ ${listaActivos.length.toLocaleString()} activos y ${listaCustodios.length.toLocaleString()} custodios indexados`);
}

document.getElementById('file-maestra').addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (!file) return;

    loadingProgress.classList.remove('hidden');
    const esCSV = file.name.toLowerCase().endsWith('.csv') || file.type === 'text/csv';

    setTimeout(() => {
        if (esCSV) {
            const textReader = new FileReader();
            textReader.onload = async (evt) => {
                try {
                    const rows = parsearCSVNativo(evt.target.result);
                    await indexarFilasMaestra(rows);
                } catch (err) {
                    alert(`Error al leer CSV: ${err.message}`);
                } finally {
                    loadingProgress.classList.add('hidden');
                }
            };
            textReader.readAsText(file, 'UTF-8');
            return;
        }

        if (typeof XLSX === 'undefined') {
            loadingProgress.classList.add('hidden');
            alert('Falta "xlsx.full.min.js" en la carpeta para leer .xlsx. Guarda tu archivo como CSV UTF-8 (*.csv) y súbelo aquí.');
            e.target.value = '';
            return;
        }

        const reader = new FileReader();
        reader.onload = async (evt) => {
            try {
                const data = new Uint8Array(evt.target.result);
                const workbook = XLSX.read(data, { type: 'array' });
                const firstSheet = workbook.Sheets[workbook.SheetNames[0]];
                const rows = XLSX.utils.sheet_to_json(firstSheet, { defval: '', raw: false });
                await indexarFilasMaestra(rows);
            } catch (err) {
                alert(`Error al procesar Excel: ${err.message}`);
            } finally {
                loadingProgress.classList.add('hidden');
            }
        };
        reader.readAsArrayBuffer(file);
    }, 50);
});

// Validar ID de Custodio cuando se modifica o se busca
async function validarIdCustodio(idRaw) {
    const cleanId = String(idRaw || '').trim();
    custodioFeedback.classList.remove('hidden', 'found', 'new');

    if (!cleanId) {
        custodioFeedback.classList.add('hidden');
        return;
    }

    const custEncontrado = await buscarCustodioDB(cleanId);
    if (custEncontrado) {
        inputIdCustodio.value = custEncontrado.id_custodio;
        inputCustodio.value = custEncontrado.custodio;
        custodioFeedback.classList.add('found');
        custodioFeedback.textContent = `👤 Custodio encontrado en base: ${custEncontrado.custodio}`;
    } else {
        inputCustodio.value = '';
        inputCustodio.focus();
        custodioFeedback.classList.add('new');
        custodioFeedback.textContent = 'ℹ️ ID no registrado en base. Digita el nombre completo del nuevo custodio.';
    }
}

inputIdCustodio.addEventListener('change', () => validarIdCustodio(inputIdCustodio.value));
document.getElementById('btn-buscar-custodio').addEventListener('click', () => validarIdCustodio(inputIdCustodio.value));

// Validar código de activo (actual o anterior C/BQT)
async function validarCodigoEnSistema(codigoRaw) {
    const codClean = String(codigoRaw || '').trim();
    if (!codClean) return null;

    ultimoCodigoLeidoRaw = codClean;
    custodioFeedback.classList.add('hidden');
    const resultado = await buscarActivoDB(codClean);
    banner.classList.remove('hidden', 'found', 'found-ant', 'not-found');

    if (resultado && resultado.activo) {
        const encontrado = resultado.activo;
        activoActualSistema = encontrado;
        inputCodigo.value = encontrado.codigo;

        if (resultado.matchType === 'anterior') {
            banner.classList.add('found-ant');
            banner.textContent = `🔄 Encontrado por Cód. Anterior (${encontrado.cod_anterior}) → Activo actual: ${encontrado.codigo}`;
        } else {
            banner.classList.add('found');
            banner.textContent = `✅ Activo encontrado (${encontrado.codigo}). Verifica o actualiza sus datos en sitio:`;
        }

        document.getElementById('sys-cod-actual').textContent = encontrado.codigo || '-';
        document.getElementById('sys-cod-ant').textContent = encontrado.cod_anterior || 'Sin código anterior';
        document.getElementById('sys-desc').textContent = encontrado.descripcion || '-';
        document.getElementById('sys-ubic').textContent = encontrado.ubicacion || '-';
        document.getElementById('sys-id-cust').textContent = encontrado.id_custodio || '-';
        document.getElementById('sys-cust').textContent = encontrado.custodio || '-';
        sysBox.classList.remove('hidden');

        inputDescripcion.value = encontrado.descripcion || '';
        if (!chkFijarSitio.checked) {
            inputUbicacion.value = encontrado.ubicacion || '';
            inputIdCustodio.value = encontrado.id_custodio || '';
            inputCustodio.value = encontrado.custodio || '';
        }
        await actualizarProgresoUbicacion();
        return resultado;
    } else {
        activoActualSistema = null;
        sysBox.classList.add('hidden');
        banner.classList.add('not-found');
        banner.textContent = totalMaestraCount > 0
            ? '⚠️ Código NO encontrado (ni como actual ni como anterior). Se registrará como sobrante / nuevo.'
            : 'ℹ️ Sin base maestra cargada. Ingresa los datos manualmente.';

        if (!chkFijarSitio.checked) {
            inputDescripcion.value = '';
        }
        return null;
    }
}

document.getElementById('btn-buscar-codigo').addEventListener('click', () => validarCodigoEnSistema(inputCodigo.value));

// Enter en el campo código (incluye soporte para pistola lectora Bluetooth/USB OTG)
inputCodigo.addEventListener('keydown', async (e) => {
    if (e.key === 'Enter') {
        e.preventDefault();
        const cod = inputCodigo.value.trim();
        if (!cod) return;
        await validarCodigoEnSistema(cod);
        if (chkModoRafaga.checked) {
            await procesarGuardadoRapido(cod);
        }
    }
});

inputCodigo.addEventListener('change', () => {
    if (!chkModoRafaga.checked) {
        validarCodigoEnSistema(inputCodigo.value);
    }
});

function calcularNovedad(sys, sitio, matchType) {
    if (!sys) return 'No en base';
    const cambios = [];
    if ((sys.ubicacion || '').toLowerCase() !== sitio.ubicacion.toLowerCase()) cambios.push('Ubicación');
    if (normalizarSinCeros(sys.id_custodio || '') !== normalizarSinCeros(sitio.id_custodio || '') ||
        (sys.custodio || '').toLowerCase() !== sitio.custodio.toLowerCase()) cambios.push('Custodio');
    if ((sys.descripcion || '').toLowerCase() !== sitio.descripcion.toLowerCase()) cambios.push('Descripción');

    const baseNovedad = cambios.length === 0 ? 'Sin cambios' : `Cambio: ${cambios.join(' + ')}`;
    return matchType === 'anterior' ? `${baseNovedad} (Cód. Ant.)` : baseNovedad;
}

// Guardado automático en Modo Ráfaga (cámara o pistola)
async function procesarGuardadoRapido(codigoEscaneado) {
    const res = await validarCodigoEnSistema(codigoEscaneado);
    const sys = res ? res.activo : null;
    const matchType = res ? res.matchType : 'manual';

    const codigoFinal = sys ? sys.codigo : codigoEscaneado.trim();
    const codNorm = normalizarSinCeros(codigoFinal);

    // Verificar si ya fue escaneado en esta sesión para no duplicar en ráfaga
    const yaExiste = registros.find(r =>
        r.codigo.toLowerCase() === codigoFinal.toLowerCase() ||
        normalizarSinCeros(r.codigo) === codNorm
    );

    if (yaExiste) {
        playBeep('dup');
        burstOverlay.className = 'burst-banner dup';
        burstOverlay.textContent = `⏭️ Ya verificado: ${codigoFinal} (${yaExiste.descripcion_sitio || 'Sin desc.'})`;
        burstOverlay.classList.remove('hidden');
        inputCodigo.value = '';
        return;
    }

    const ubicSitio = inputUbicacion.value.trim() || (sys ? sys.ubicacion : 'Sin ubicación');
    const idCustSitio = inputIdCustodio.value.trim() || (sys ? sys.id_custodio : '');
    const custSitio = inputCustodio.value.trim() || (sys ? sys.custodio : 'Sin custodio');
    const descSitio = sys ? (sys.descripcion || 'Activo verificado') : 'Bien sin registro en base';

    const datosSitio = {
        descripcion: descSitio,
        ubicacion: ubicSitio,
        id_custodio: idCustSitio,
        custodio: custSitio
    };

    const novedad = calcularNovedad(sys, datosSitio, matchType);

    const nuevo = {
        id: Date.now().toString(),
        novedad: novedad,
        codigo: codigoFinal,
        cod_anterior: sys ? (sys.cod_anterior || '') : '',
        codigo_leido: codigoEscaneado.trim(),
        descripcion_sitio: descSitio,
        ubicacion_sitio: ubicSitio,
        id_custodio_sitio: idCustSitio,
        custodio_sitio: custSitio,
        estado_fisico: inputEstado.value,
        observacion: matchType === 'anterior'
            ? `Leído con código anterior: ${codigoEscaneado.trim()}`
            : inputObservacion.value.trim(),
        descripcion_sistema: sys ? sys.descripcion : '',
        ubicacion_sistema: sys ? sys.ubicacion : '',
        id_custodio_sistema: sys ? sys.id_custodio : '',
        custodio_sistema: sys ? sys.custodio : '',
        fecha: new Date().toLocaleString('es-EC')
    };

    await guardarCapturaDB(nuevo);
    await guardarCustodioCatalogoDB(idCustSitio, custSitio);
    registros.push(nuevo);
    renderTable(searchInput.value);
    await actualizarProgresoUbicacion();

    if (sys) {
        playBeep('ok');
        if (navigator.vibrate) navigator.vibrate(100);
        burstOverlay.className = 'burst-banner ok';
        const tagAnt = matchType === 'anterior' ? ` [Vía ${codigoEscaneado.trim()}]` : '';
        burstOverlay.textContent = `✅ Guardado: ${codigoFinal}${tagAnt} — ${descSitio}`;
    } else {
        playBeep('warn');
        if (navigator.vibrate) navigator.vibrate([120, 80, 120]);
        burstOverlay.className = 'burst-banner warn';
        burstOverlay.textContent = `⚠️ Guardado (NO EN BASE): ${codigoFinal}`;
    }
    burstOverlay.classList.remove('hidden');

    inputCodigo.value = '';
    inputDescripcion.value = '';
    activoActualSistema = null;
}

// Guardado manual desde formulario
form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const codigoVal = inputCodigo.value.trim();
    const codNorm = normalizarSinCeros(codigoVal);

    const existeIndex = registros.findIndex(r =>
        r.codigo.toLowerCase() === codigoVal.toLowerCase() ||
        normalizarSinCeros(r.codigo) === codNorm
    );
    if (existeIndex !== -1) {
        if (!confirm(`El código "${registros[existeIndex].codigo}" ya fue verificado. ¿Deseas reemplazar el registro anterior?`)) {
            return;
        }
        await eliminarCapturaDB(registros[existeIndex].id);
        registros.splice(existeIndex, 1);
    }

    const datosSitio = {
        descripcion: inputDescripcion.value.trim(),
        ubicacion: inputUbicacion.value.trim(),
        id_custodio: inputIdCustodio.value.trim(),
        custodio: inputCustodio.value.trim()
    };

    const leidoPorAnterior = activoActualSistema &&
        activoActualSistema.cod_anterior &&
        normalizarSinCeros(ultimoCodigoLeidoRaw) === normalizarSinCeros(activoActualSistema.cod_anterior);

    const novedad = calcularNovedad(activoActualSistema, datosSitio, leidoPorAnterior ? 'anterior' : 'actual');
    let obsFinal = inputObservacion.value.trim();
    if (leidoPorAnterior && !obsFinal) {
        obsFinal = `Leído con código anterior: ${ultimoCodigoLeidoRaw}`;
    }

    const nuevo = {
        id: Date.now().toString(),
        novedad: novedad,
        codigo: codigoVal,
        cod_anterior: activoActualSistema ? (activoActualSistema.cod_anterior || '') : '',
        codigo_leido: ultimoCodigoLeidoRaw || codigoVal,
        descripcion_sitio: datosSitio.descripcion,
        ubicacion_sitio: datosSitio.ubicacion,
        id_custodio_sitio: datosSitio.id_custodio,
        custodio_sitio: datosSitio.custodio,
        estado_fisico: inputEstado.value,
        observacion: obsFinal,
        descripcion_sistema: activoActualSistema ? activoActualSistema.descripcion : '',
        ubicacion_sistema: activoActualSistema ? activoActualSistema.ubicacion : '',
        id_custodio_sistema: activoActualSistema ? activoActualSistema.id_custodio : '',
        custodio_sistema: activoActualSistema ? activoActualSistema.custodio : '',
        fecha: new Date().toLocaleString('es-EC')
    };

    await guardarCapturaDB(nuevo);
    await guardarCustodioCatalogoDB(datosSitio.id_custodio, datosSitio.custodio);

    registros.push(nuevo);
    renderTable(searchInput.value);
    await actualizarProgresoUbicacion();
    showToast(`💾 Guardado (${novedad})`);

    inputCodigo.value = '';
    inputDescripcion.value = '';
    inputObservacion.value = '';
    ultimoCodigoLeidoRaw = '';
    activoActualSistema = null;
    banner.classList.add('hidden');
    sysBox.classList.add('hidden');
    custodioFeedback.classList.add('hidden');

    if (!chkFijarSitio.checked) {
        inputUbicacion.value = '';
        inputIdCustodio.value = '';
        inputCustodio.value = '';
    }
    inputCodigo.focus();
});

function renderTable(filtro = '') {
    tbody.innerHTML = '';
    const term = filtro.toLowerCase();
    const filtrados = registros.filter(r =>
        r.codigo.toLowerCase().includes(term) ||
        (r.cod_anterior || '').toLowerCase().includes(term) ||
        (r.codigo_leido || '').toLowerCase().includes(term) ||
        r.novedad.toLowerCase().includes(term) ||
        r.descripcion_sitio.toLowerCase().includes(term) ||
        r.ubicacion_sitio.toLowerCase().includes(term) ||
        r.custodio_sitio.toLowerCase().includes(term)
    );

    countSpan.textContent = registros.length;

    filtrados.slice().reverse().forEach((reg) => {
        let tagClass = 'modificado';
        if (reg.novedad.startsWith('Sin cambios')) tagClass = 'sin-cambios';
        if (reg.novedad === 'No en base') tagClass = 'no-encontrado';

        const tr = document.createElement('tr');
        tr.innerHTML = `
            <td><span class="tag ${tagClass}">${escapeHtml(reg.novedad)}</span></td>
            <td><strong>${escapeHtml(reg.codigo)}</strong></td>
            <td>${escapeHtml(reg.cod_anterior || '-')}</td>
            <td>${escapeHtml(reg.codigo_leido || reg.codigo)}</td>
            <td>${escapeHtml(reg.descripcion_sitio)}</td>
            <td>${escapeHtml(reg.ubicacion_sitio)}</td>
            <td>${escapeHtml(reg.ubicacion_sistema || '-')}</td>
            <td>${escapeHtml(reg.custodio_sitio)}</td>
            <td>${escapeHtml(reg.custodio_sistema || '-')}</td>
            <td>${escapeHtml(reg.fecha)}</td>
            <td><button class="btn-del" onclick="eliminarRegistro('${reg.id}')">X</button></td>
        `;
        tbody.appendChild(tr);
    });
}

function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text || '';
    return div.innerHTML;
}

function showToast(msg) {
    const toast = document.getElementById('toast');
    toast.textContent = msg;
    toast.classList.remove('hidden');
    setTimeout(() => toast.classList.add('hidden'), 2600);
}

window.eliminarRegistro = async function(id) {
    if (confirm('¿Eliminar este registro verificado?')) {
        await eliminarCapturaDB(id);
        registros = registros.filter(r => r.id !== id);
        renderTable(searchInput.value);
        await actualizarProgresoUbicacion();
    }
};

document.getElementById('btn-clear-all').addEventListener('click', async () => {
    if (registros.length === 0) return;
    if (confirm('⚠️ ¿Borrar todas las capturas verificadas? Exporta primero a Excel/CSV.')) {
        await limpiarStoreDB(STORE_CAPTURAS);
        registros = [];
        renderTable();
        await actualizarProgresoUbicacion();
    }
});

searchInput.addEventListener('input', (e) => renderTable(e.target.value));

// ==========================================
// ESCÁNER DE CÁMARA + ZOOM + LINTERNA + RÁFAGA
// ==========================================
const btnScan = document.getElementById('btn-scan');
const btnStopScan = document.getElementById('btn-stop-scan');
const readerDiv = document.getElementById('reader');
const cameraTools = document.getElementById('camera-tools');
const zoomSlider = document.getElementById('camera-zoom');
const zoomValLabel = document.getElementById('zoom-val');
const btnTorch = document.getElementById('btn-torch');

function inicializarControlesLente() {
    try {
        const videoElem = document.querySelector('#reader video');
        if (!videoElem || !videoElem.srcObject) return;
        const track = videoElem.srcObject.getVideoTracks()[0];
        if (!track || typeof track.getCapabilities !== 'function') return;

        const caps = track.getCapabilities();
        cameraTools.classList.remove('hidden');

        // Configurar slider de zoom si el hardware del celular lo soporta
        if (caps.zoom) {
            zoomSlider.min = caps.zoom.min || 1;
            zoomSlider.max = Math.min(caps.zoom.max || 4, 5);
            zoomSlider.step = caps.zoom.step || 0.1;
            zoomSlider.value = caps.zoom.min || 1;
            zoomValLabel.textContent = `${Number(zoomSlider.value).toFixed(1)}x`;
            zoomSlider.parentElement.classList.remove('hidden');
        } else {
            zoomSlider.parentElement.classList.add('hidden');
        }

        // Configurar botón de linterna si el teléfono tiene flash
        if (caps.torch) {
            btnTorch.classList.remove('hidden');
            torchOn = false;
            btnTorch.classList.remove('torch-on');
            btnTorch.textContent = '🔦 Linterna';
        } else {
            btnTorch.classList.add('hidden');
        }
    } catch (e) {}
}

zoomSlider.addEventListener('input', async () => {
    const val = parseFloat(zoomSlider.value);
    zoomValLabel.textContent = `${val.toFixed(1)}x`;
    try {
        const videoElem = document.querySelector('#reader video');
        const track = videoElem?.srcObject?.getVideoTracks()[0];
        if (track) {
            await track.applyConstraints({ advanced: [{ zoom: val }] });
        }
    } catch (e) {}
});

btnTorch.addEventListener('click', async () => {
    try {
        const videoElem = document.querySelector('#reader video');
        const track = videoElem?.srcObject?.getVideoTracks()[0];
        if (track) {
            torchOn = !torchOn;
            await track.applyConstraints({ advanced: [{ torch: torchOn }] });
            btnTorch.classList.toggle('torch-on', torchOn);
            btnTorch.textContent = torchOn ? '💡 Apagar Luz' : '🔦 Linterna';
        }
    } catch (e) {
        showToast('Linterna no disponible en este lente');
    }
});

btnScan.addEventListener('click', async () => {
    if (typeof Html5Qrcode === 'undefined') {
        alert('Falta el archivo html5-qrcode.min.js en la carpeta.');
        return;
    }

    // Activar contexto de audio con interacción del usuario
    try {
        if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
        if (audioCtx.state === 'suspended') audioCtx.resume();
    } catch (e) {}

    readerDiv.classList.remove('hidden');
    btnScan.classList.add('hidden');
    btnStopScan.classList.remove('hidden');
    ultimoScanBurst = '';

    html5QrCode = new Html5Qrcode("reader");
    try {
        await html5QrCode.start(
            { facingMode: "environment" },
            {
                fps: 12,
                qrbox: { width: 260, height: 130 },
                experimentalFeatures: { useBarCodeDetectorIfSupported: true }
            },
            async (decodedText) => {
                const cod = decodedText.trim();
                if (!cod) return;

                if (chkModoRafaga.checked) {
                    // MODO RÁFAGA: evita lecturas repetidas en milisegundos, guarda directo y sigue abierto
                    if (burstCooldown || cod === ultimoScanBurst) return;
                    burstCooldown = true;
                    ultimoScanBurst = cod;

                    await procesarGuardadoRapido(cod);

                    setTimeout(() => {
                        burstCooldown = false;
                        // Permitir re-escanear el mismo código solo tras 3.5 segundos si el usuario apunta de nuevo
                        setTimeout(() => { if (ultimoScanBurst === cod) ultimoScanBurst = ''; }, 2300);
                    }, 1200);
                } else {
                    // MODO MANUAL SENCILLO: detiene cámara, llena formulario y espera validación del usuario
                    inputCodigo.value = cod;
                    if (navigator.vibrate) navigator.vibrate(150);
                    await detenerCamara();
                    await validarCodigoEnSistema(cod);
                }
            }
        );
        // Dar 400ms para que el stream de video monte y leer capacidades de zoom/linterna
        setTimeout(inicializarControlesLente, 400);
    } catch (err) {
        alert('No se pudo abrir la cámara. Verifica permisos y conexión HTTPS/localhost.');
        detenerCamara();
    }
});

btnStopScan.addEventListener('click', detenerCamara);

async function detenerCamara() {
    if (html5QrCode) {
        try { await html5QrCode.stop(); html5QrCode.clear(); } catch (e) {}
    }
    readerDiv.classList.add('hidden');
    cameraTools.classList.add('hidden');
    btnScan.classList.remove('hidden');
    btnStopScan.classList.add('hidden');
    torchOn = false;
}

// ==========================================
// EXPORTACIÓN EXCEL Y CSV
// ==========================================
document.getElementById('btn-export-xlsx').addEventListener('click', () => {
    if (registros.length === 0) { alert('No hay registros para exportar.'); return; }
    if (typeof XLSX === 'undefined') { alert('Falta xlsx.full.min.js en la carpeta. Usa el botón "📄 CSV" (abre directo en Excel).'); return; }

    const dataExport = registros.map(r => ({
        'Novedad': r.novedad,
        'Codigo_Actual': r.codigo,
        'Cod_Anterior': r.cod_anterior,
        'Codigo_Leido_Etiqueta': r.codigo_leido,
        'Descripcion_Sitio': r.descripcion_sitio,
        'Ubicacion_Sitio': r.ubicacion_sitio,
        'ID_Custodio_Sitio': r.id_custodio_sitio,
        'Custodio_Sitio': r.custodio_sitio,
        'Estado_Fisico': r.estado_fisico,
        'Observacion': r.observacion,
        'Ubicacion_Sistema': r.ubicacion_sistema,
        'ID_Custodio_Sistema': r.id_custodio_sistema,
        'Custodio_Sistema': r.custodio_sistema,
        'Descripcion_Sistema': r.descripcion_sistema,
        'Fecha_Verificacion': r.fecha
    }));

    const ws = XLSX.utils.json_to_sheet(dataExport);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Validacion_Activos");
    XLSX.writeFile(wb, `Validacion_Activos_${new Date().toISOString().slice(0, 10)}.xlsx`);
});

document.getElementById('btn-export-csv').addEventListener('click', () => {
    if (registros.length === 0) { alert('No hay registros para exportar.'); return; }
    const headers = ['Novedad', 'Codigo_Actual', 'Cod_Anterior', 'Codigo_Leido_Etiqueta', 'Descripcion_Sitio', 'Ubicacion_Sitio', 'ID_Custodio_Sitio', 'Custodio_Sitio', 'Estado_Fisico', 'Observacion', 'Ubicacion_Sistema', 'ID_Custodio_Sistema', 'Custodio_Sistema', 'Fecha_Verificacion'];
    const rows = registros.map(r => [
        r.novedad, r.codigo, r.cod_anterior, r.codigo_leido, r.descripcion_sitio, r.ubicacion_sitio, r.id_custodio_sitio, r.custodio_sitio,
        r.estado_fisico, r.observacion, r.ubicacion_sistema, r.id_custodio_sistema, r.custodio_sistema, r.fecha
    ].map(val => `"${String(val || '').replace(/"/g, '""')}"`).join(';'));

    const csvContent = '\uFEFF' + [headers.join(';'), ...rows].join('\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `Validacion_Activos_${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
});

(async function boot() {
    try {
        await initDB();
        await actualizarEstadoMaestra();
        registros = await cargarCapturasDB();
        renderTable();
    } catch (err) {
        alert('Error al inicializar la base de datos local IndexedDB: ' + err.message);
    }
})();
