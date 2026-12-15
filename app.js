const DB_NAME = 'ActivosOfflineDB_v6';
const DB_VERSION = 1;
const STORE_MAESTRA = 'base_maestra';
const STORE_CUSTODIOS = 'catalogo_custodios';
const STORE_CAPTURAS = 'capturas_sitio';

let db = null;
let totalMaestraCount = 0;
let registros = [];
let activoActualSistema = null;
let html5QrCode = null;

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
const custodioFeedback = document.getElementById('custodio-feedback');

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

// Normalizar código o cédula quitando ceros a la izquierda (ej: "0000000002" -> "2", "0912345678" -> "912345678")
function normalizarSinCeros(val) {
    const clean = String(val || '').trim().toUpperCase();
    if (!clean) return '';
    if (/^\d+$/.test(clean)) {
        return clean.replace(/^0+/, '') || '0';
    }
    return clean;
}

// Inicializar IndexedDB (Activos + Catálogo de Custodios + Capturas)
function initDB() {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, DB_VERSION);

        request.onupgradeneeded = (e) => {
            const database = e.target.result;
            if (!database.objectStoreNames.contains(STORE_MAESTRA)) {
                const store = database.createObjectStore(STORE_MAESTRA, { keyPath: 'codKey' });
                store.createIndex('idx_sin_ceros', 'codSinCeros', { unique: false });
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
        const store = tx.objectStore(STORE_MAESTRA);
        const req = store.count();
        req.onsuccess = () => resolve(req.result || 0);
        req.onerror = () => resolve(0);
    });
}

function contarCustodiosDB() {
    return new Promise((resolve) => {
        const tx = db.transaction(STORE_CUSTODIOS, 'readonly');
        const store = tx.objectStore(STORE_CUSTODIOS);
        const req = store.count();
        req.onsuccess = () => resolve(req.result || 0);
        req.onerror = () => resolve(0);
    });
}

// Guardar activos y catálogo único de custodios en IndexedDB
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

// Registrar o actualizar un custodio en el catálogo local (incluso si se digitó nuevo en campo)
function guardarCustodioCatalogoDB(idRaw, nombreRaw) {
    return new Promise((resolve) => {
        const idClean = String(idRaw || '').trim();
        const nombreClean = String(nombreRaw || '').trim();
        if (!idClean || !nombreClean) { resolve(); return; }

        const tx = db.transaction(STORE_CUSTODIOS, 'readwrite');
        const store = tx.objectStore(STORE_CUSTODIOS);
        store.put({
            idKey: idClean.toUpperCase(),
            idSinCeros: normalizarSinCeros(idClean),
            id_custodio: idClean,
            custodio: nombreClean
        });
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
    });
}

// Buscar activo por código (exacto o sin ceros)
function buscarActivoDB(codInput) {
    return new Promise((resolve) => {
        const codUpper = String(codInput || '').trim().toUpperCase();
        if (!codUpper) { resolve(null); return; }

        const tx = db.transaction(STORE_MAESTRA, 'readonly');
        const store = tx.objectStore(STORE_MAESTRA);

        const reqExacto = store.get(codUpper);
        reqExacto.onsuccess = () => {
            if (reqExacto.result) {
                resolve(reqExacto.result);
                return;
            }
            const sinCeros = normalizarSinCeros(codUpper);
            if (store.indexNames.contains('idx_sin_ceros')) {
                const index = store.index('idx_sin_ceros');
                const reqIndex = index.get(sinCeros);
                reqIndex.onsuccess = () => resolve(reqIndex.result || null);
                reqIndex.onerror = () => resolve(null);
            } else {
                resolve(null);
            }
        };
        reqExacto.onerror = () => resolve(null);
    });
}

// Buscar custodio por ID / Cédula (exacto o sin cero inicial)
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
                const index = store.index('idx_id_sin_ceros');
                const reqIndex = index.get(sinCeros);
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
        const store = tx.objectStore(STORE_CAPTURAS);
        const req = store.getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => resolve([]);
    });
}

function guardarCapturaDB(item) {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_CAPTURAS, 'readwrite');
        const store = tx.objectStore(STORE_CAPTURAS);
        store.put(item);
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
        maestraStats.textContent = `✅ IndexedDB: ${totalMaestraCount.toLocaleString()} activos y ${totalCust.toLocaleString()} custodios indexados.`;
        maestraStats.classList.remove('hidden');
    } else {
        badgeMaestra.textContent = 'Sin Base Maestra';
        badgeMaestra.className = 'badge warning';
        maestraStats.classList.add('hidden');
    }
}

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
        showToast('Base maestra eliminada');
    }
});

document.getElementById('btn-download-template').addEventListener('click', () => {
    const csv = '\uFEFFCodigo;Descripcion;Ubicacion;ID_Custodio;Custodio\n0000000002;Monitor Dell 24 pulgadas;Bloque D - Lab 2;1712345678;Juan Perez\n0000000015;CPU HP ProDesk 600;Bloque D - Lab 2;0923456789;Maria Lopez';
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
        const clean = String(k).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, "_").trim();
        keyMap[clean] = k;
    });

    const colCod = keyMap['codigo'] || keyMap['codigo_barras'] || keyMap['codigo_activo'] || keyMap['activo'] || keyMap['serie'] || keyMap['cod'];
    if (!colCod) {
        throw new Error('No se encontró la columna "Codigo" o "Codigo_Barras" en la primera fila.');
    }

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

        const idCustRaw = colIdCust ? String(r[colIdCust] ?? '').trim() : '';
        const custRaw = colCust ? String(r[colCust] ?? '').trim() : '';

        const codUpper = codRaw.toUpperCase();
        mapaActivos.set(codUpper, {
            codKey: codUpper,
            codSinCeros: normalizarSinCeros(codUpper),
            codigo: codRaw,
            descripcion: colDesc ? String(r[colDesc] ?? '').trim() : '',
            ubicacion: colUbic ? String(r[colUbic] ?? '').trim() : '',
            id_custodio: idCustRaw,
            custodio: custRaw
        });

        // Indexar custodio único en paralelo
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
        // No existe en base: limpiar para que digite el nuevo nombre (o mantener si ya estaba escribiendo uno nuevo)
        inputCustodio.value = '';
        inputCustodio.focus();
        custodioFeedback.classList.add('new');
        custodioFeedback.textContent = 'ℹ️ ID no registrado en base. Digita el nombre completo del nuevo custodio.';
    }
}

inputIdCustodio.addEventListener('change', () => {
    validarIdCustodio(inputIdCustodio.value);
});

document.getElementById('btn-buscar-custodio').addEventListener('click', () => {
    validarIdCustodio(inputIdCustodio.value);
});

// Validar código de activo contra IndexedDB (con o sin ceros a la izquierda)
async function validarCodigoEnSistema(codigoRaw) {
    const codClean = codigoRaw.trim();
    if (!codClean) return;

    custodioFeedback.classList.add('hidden');
    const encontrado = await buscarActivoDB(codClean);
    banner.classList.remove('hidden', 'found', 'not-found');

    if (encontrado) {
        activoActualSistema = encontrado;
        inputCodigo.value = encontrado.codigo;

        banner.classList.add('found');
        banner.textContent = `✅ Activo encontrado (${encontrado.codigo}). Verifica o actualiza sus datos en sitio:`;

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
    } else {
        activoActualSistema = null;
        sysBox.classList.add('hidden');
        banner.classList.add('not-found');
        banner.textContent = totalMaestraCount > 0
            ? '⚠️ Código NO encontrado en la base maestra. Se registrará como sobrante / nuevo.'
            : 'ℹ️ Sin base maestra cargada. Ingresa los datos manualmente.';

        if (!chkFijarSitio.checked) {
            inputDescripcion.value = '';
        }
    }
}

document.getElementById('btn-buscar-codigo').addEventListener('click', () => {
    validarCodigoEnSistema(inputCodigo.value);
});

inputCodigo.addEventListener('change', () => {
    validarCodigoEnSistema(inputCodigo.value);
});

function calcularNovedad(sys, sitio) {
    if (!sys) return 'No en base';
    const cambios = [];
    if ((sys.ubicacion || '').toLowerCase() !== sitio.ubicacion.toLowerCase()) cambios.push('Ubicación');
    if (normalizarSinCeros(sys.id_custodio || '') !== normalizarSinCeros(sitio.id_custodio || '') ||
        (sys.custodio || '').toLowerCase() !== sitio.custodio.toLowerCase()) cambios.push('Custodio');
    if ((sys.descripcion || '').toLowerCase() !== sitio.descripcion.toLowerCase()) cambios.push('Descripción');

    return cambios.length === 0 ? 'Sin cambios' : `Cambio: ${cambios.join(' + ')}`;
}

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

    const novedad = calcularNovedad(activoActualSistema, datosSitio);

    const nuevo = {
        id: Date.now().toString(),
        novedad: novedad,
        codigo: codigoVal,
        descripcion_sitio: datosSitio.descripcion,
        ubicacion_sitio: datosSitio.ubicacion,
        id_custodio_sitio: datosSitio.id_custodio,
        custodio_sitio: datosSitio.custodio,
        estado_fisico: inputEstado.value,
        observacion: inputObservacion.value.trim(),
        descripcion_sistema: activoActualSistema ? activoActualSistema.descripcion : '',
        ubicacion_sistema: activoActualSistema ? activoActualSistema.ubicacion : '',
        id_custodio_sistema: activoActualSistema ? activoActualSistema.id_custodio : '',
        custodio_sistema: activoActualSistema ? activoActualSistema.custodio : '',
        fecha: new Date().toLocaleString('es-EC')
    };

    await guardarCapturaDB(nuevo);
    // Guardar también el custodio en el catálogo local para futuros escaneos en la misma jornada
    await guardarCustodioCatalogoDB(datosSitio.id_custodio, datosSitio.custodio);

    registros.push(nuevo);
    renderTable(searchInput.value);
    showToast(`💾 Guardado (${novedad})`);

    inputCodigo.value = '';
    inputDescripcion.value = '';
    inputObservacion.value = '';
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
        r.novedad.toLowerCase().includes(term) ||
        r.descripcion_sitio.toLowerCase().includes(term) ||
        r.ubicacion_sitio.toLowerCase().includes(term) ||
        r.custodio_sitio.toLowerCase().includes(term)
    );

    countSpan.textContent = registros.length;

    filtrados.slice().reverse().forEach((reg) => {
        let tagClass = 'modificado';
        if (reg.novedad === 'Sin cambios') tagClass = 'sin-cambios';
        if (reg.novedad === 'No en base') tagClass = 'no-encontrado';

        const tr = document.createElement('tr');
        tr.innerHTML = `
            <td><span class="tag ${tagClass}">${escapeHtml(reg.novedad)}</span></td>
            <td><strong>${escapeHtml(reg.codigo)}</strong></td>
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
    }
};

document.getElementById('btn-clear-all').addEventListener('click', async () => {
    if (registros.length === 0) return;
    if (confirm('⚠️ ¿Borrar todas las capturas verificadas? Exporta primero a Excel/CSV.')) {
        await limpiarStoreDB(STORE_CAPTURAS);
        registros = [];
        renderTable();
    }
});

searchInput.addEventListener('input', (e) => renderTable(e.target.value));

// Escáner de cámara
const btnScan = document.getElementById('btn-scan');
const btnStopScan = document.getElementById('btn-stop-scan');
const readerDiv = document.getElementById('reader');

btnScan.addEventListener('click', async () => {
    if (typeof Html5Qrcode === 'undefined') {
        alert('Falta el archivo html5-qrcode.min.js en la carpeta.');
        return;
    }
    readerDiv.classList.remove('hidden');
    btnScan.classList.add('hidden');
    btnStopScan.classList.remove('hidden');

    html5QrCode = new Html5Qrcode("reader");
    try {
        await html5QrCode.start(
            { facingMode: "environment" },
            { fps: 10, qrbox: { width: 250, height: 120 } },
            (decodedText) => {
                inputCodigo.value = decodedText;
                if (navigator.vibrate) navigator.vibrate(150);
                detenerCamara();
                validarCodigoEnSistema(decodedText);
            }
        );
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
    btnScan.classList.remove('hidden');
    btnStopScan.classList.add('hidden');
}

document.getElementById('btn-export-xlsx').addEventListener('click', () => {
    if (registros.length === 0) { alert('No hay registros para exportar.'); return; }
    if (typeof XLSX === 'undefined') { alert('Falta xlsx.full.min.js en la carpeta. Usa el botón "📄 CSV" (abre directo en Excel).'); return; }

    const dataExport = registros.map(r => ({
        'Novedad': r.novedad,
        'Codigo_Barras': r.codigo,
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
    const headers = ['Novedad', 'Codigo_Barras', 'Descripcion_Sitio', 'Ubicacion_Sitio', 'ID_Custodio_Sitio', 'Custodio_Sitio', 'Estado_Fisico', 'Observacion', 'Ubicacion_Sistema', 'ID_Custodio_Sistema', 'Custodio_Sistema', 'Fecha_Verificacion'];
    const rows = registros.map(r => [
        r.novedad, r.codigo, r.descripcion_sitio, r.ubicacion_sitio, r.id_custodio_sitio, r.custodio_sitio,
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
