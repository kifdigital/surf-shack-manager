'use strict';

/*
  Surf Shack Manager — app de captura manual.
  Backend ya verificado en Supabase (Fase 2 real + parches 002b/002c).
  RPC usadas, con sus firmas exactas:
    ssm2_create_note(p_note jsonb, p_items jsonb)
    ssm2_update_note(p_note_id uuid, p_note jsonb, p_items jsonb, p_change_reason text)
    ssm2_cancel_note(p_note_id uuid, p_cancellation_reason text)
    ssm2_generate_monthly_closure(p_year integer, p_month integer)
  Solo se usa la clave pública anon/publishable. Nunca service_role.
*/

const STORAGE_KEY = 'surfShackManager.supabaseConfig.v1';
const RATES = { services: 0.10, products: 0.05, trips: 0.20, non_commissionable: 0 };
const CATEGORY_LABELS = {
  services: 'Servicios / renta / clases (10%)',
  products: 'Productos / artículos (5%)',
  trips: 'Viajes (20%)',
  non_commissionable: 'NC — No comisionable (daño / reparación) — 0%'
};
const MANUAL_CATEGORIES = ['products', 'non_commissionable'];

let supabaseClient = null;
let currentUser = null;
let currentProfile = null;
let catalogItems = [];
let editingNoteId = null;
let notesCache = [];
const NOTES_PAGE_SIZE = 50;
let notesLimit = NOTES_PAGE_SIZE; // null = todas las notas
let notesTotal = null;
let evidenceLimit = NOTES_PAGE_SIZE; // null = todas las evidencias
let evidenceTotal = null;
let selectedPhotoFile = null; // foto tomada o elegida de galería/archivos
let photoObjectUrl = null;

const $ = (id) => document.getElementById(id);
const money = new Intl.NumberFormat('es-MX', { style: 'currency', currency: 'MXN' });

function showMessage(text, type = 'info') {
  const box = $('globalMessage');
  box.textContent = text;
  box.className = `message ${type}`;
  box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}
function clearMessage() {
  $('globalMessage').className = 'message hidden';
  $('globalMessage').textContent = '';
}
function friendlyError(error, fallback = 'Ocurrió un error. Revisa los datos e inténtalo de nuevo.') {
  if (!error) return fallback;
  const msg = String(error.message || error.details || error.hint || error || '');
  if (/invalid login credentials/i.test(msg)) return 'Correo o contraseña incorrectos.';
  if (/email not confirmed/i.test(msg)) return 'Ese correo todavía no está confirmado en Supabase Authentication.';
  if (/failed to fetch|network/i.test(msg)) return 'No se pudo conectar con Supabase. Revisa internet, la Project URL y la clave pública.';
  if (/jwt|api key|apikey|unauthorized|401/i.test(msg)) return 'Supabase rechazó la conexión. Revisa que la Project URL y la clave anon/publishable sean del mismo proyecto.';
  return msg || fallback;
}
function round2(n) { return Math.round((Number(n) + Number.EPSILON) * 100) / 100; }
function todayLocalISO() {
  const d = new Date();
  const local = new Date(d.getTime() - d.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 10);
}
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>'"]/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;'
  }[c]));
}

/* ---------------- Configuración segura ---------------- */
function decodeJwtPayload(token) {
  const parts = String(token).split('.');
  if (parts.length !== 3) return null;
  try {
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    return JSON.parse(atob(padded));
  } catch { return null; }
}
function validateConfig(url, key) {
  let parsed;
  try { parsed = new URL(url); } catch { throw new Error('La Project URL no es válida. Debe verse como https://tu-proyecto.supabase.co'); }
  if (parsed.protocol !== 'https:' || !parsed.hostname.endsWith('.supabase.co')) {
    throw new Error('La Project URL debe ser la de Supabase, con formato https://tu-proyecto.supabase.co');
  }
  const cleanKey = key.trim();
  if (/service_role/i.test(cleanKey) || cleanKey.startsWith('sb_secret_')) {
    throw new Error('Esa parece una clave secreta/service_role. No la uses aquí. Pega solo la clave pública anon/publishable.');
  }
  const payload = decodeJwtPayload(cleanKey);
  if (payload && payload.role && payload.role !== 'anon') {
    throw new Error(`Esa clave tiene rol “${payload.role}”, no “anon”. Por seguridad no se guardó. Usa la clave pública anon/publishable.`);
  }
  if (!cleanKey.startsWith('sb_publishable_') && !(payload && payload.role === 'anon')) {
    throw new Error('No reconozco esa clave como anon/publishable. Revisa en Supabase Settings → API y copia la clave pública, nunca service_role.');
  }
  return { url: parsed.origin, key: cleanKey };
}
function loadConfig() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const cfg = JSON.parse(raw);
    return validateConfig(cfg.url || '', cfg.key || '');
  } catch {
    localStorage.removeItem(STORAGE_KEY);
    return null;
  }
}
function initSupabase(cfg) {
  if (!window.supabase || !window.supabase.createClient) {
    throw new Error('No cargó la librería de Supabase. Revisa tu conexión a internet y recarga la página.');
  }
  supabaseClient = window.supabase.createClient(cfg.url, cfg.key, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
  });
  $('projectUrl').value = cfg.url;
  $('anonKey').value = cfg.key;
}
async function refreshSession() {
  if (!supabaseClient) {
    $('configSection').classList.remove('hidden');
    $('loginSection').classList.add('hidden');
    $('appSection').classList.add('hidden');
    $('sessionBox').classList.add('hidden');
    return;
  }
  const { data, error } = await supabaseClient.auth.getSession();
  if (error) throw error;
  currentUser = data.session?.user || null;
  if (!currentUser) {
    currentProfile = null;
    $('configSection').classList.add('hidden');
    $('loginSection').classList.remove('hidden');
    $('appSection').classList.add('hidden');
    $('sessionBox').classList.add('hidden');
    return;
  }
  await loadProfile();
  $('configSection').classList.add('hidden');
  $('loginSection').classList.add('hidden');
  $('appSection').classList.remove('hidden');
  $('sessionBox').classList.remove('hidden');
  await Promise.all([loadCatalog(), loadNotes(), loadMonthSummary()]);
  updateSummary();
}
async function loadProfile() {
  const { data, error } = await supabaseClient
    .from('profiles')
    .select('id, display_name, role, is_active')
    .eq('id', currentUser.id)
    .single();
  if (error) throw new Error(`Entraste, pero no se pudo leer tu perfil: ${friendlyError(error)}`);
  if (!data.is_active) throw new Error('Tu perfil existe, pero no está activo. Pide a Tony que lo revise en Supabase.');
  currentProfile = data;
  $('profileName').textContent = data.display_name;
  $('profileRole').textContent = data.role === 'admin' ? 'Administrador' : 'Staff';
  $('accountInfo').innerHTML = `<strong>${escapeHtml(data.display_name)}</strong> · ${data.role === 'admin' ? 'Administrador' : 'Staff'}<br><span class="muted">${escapeHtml(currentUser.email || '')}</span>`;
  document.querySelectorAll('.admin-only').forEach((el) => {
    el.classList.toggle('hidden', data.role !== 'admin');
  });
  if (data.role !== 'admin' && !$('tab-closure').classList.contains('hidden')) switchTab('capture');
}

/* ---------------- Catálogo y renglones ---------------- */
async function loadCatalog() {
  const { data, error } = await supabaseClient
    .from('catalog_items')
    .select('id, category, code, name, pricing_type, default_unit_price, commission_rate, sort_order, is_active')
    .eq('is_active', true)
    .order('sort_order', { ascending: true })
    .order('name', { ascending: true });
  if (error) {
    catalogItems = [];
    showMessage(`No se pudo cargar el catálogo; puedes capturar todo manualmente. Detalle: ${friendlyError(error)}`, 'error');
  } else {
    // El servidor exige productos y NC manuales, sin catálogo.
    catalogItems = (data || []).filter((i) => !MANUAL_CATEGORIES.includes(i.category));
  }
  document.querySelectorAll('.item-card').forEach((card) => fillCatalogSelect(card, card.dataset.catalogItemId || ''));
}
function fillCatalogSelect(card, selectedId = '') {
  const select = card.querySelector('.item-source');
  const current = selectedId || select.value;
  select.innerHTML = '<option value="">✍️ Manual (escribir concepto y precio)</option>';
  for (const category of ['services', 'trips']) {
    const groupItems = catalogItems.filter((i) => i.category === category);
    if (!groupItems.length) continue;
    const group = document.createElement('optgroup');
    group.label = CATEGORY_LABELS[category];
    for (const item of groupItems) {
      const opt = document.createElement('option');
      opt.value = item.id;
      opt.textContent = `${item.name} — ${money.format(Number(item.default_unit_price || 0))}`;
      group.appendChild(opt);
    }
    select.appendChild(group);
  }
  select.value = [...select.options].some((o) => o.value === current) ? current : '';
  card.dataset.catalogItemId = select.value;
}

/* Precios por día/semana conocidos (el catálogo trae precio por hora) */
function priceForUnit(itemName, unit, hourPrice) {
  const n = String(itemName || '').toLowerCase();
  if (unit === 'day') {
    if (n.includes('boogie')) return 600;
    if (n.includes('tabla') || n.includes('surfboard')) return 900;
    if (n.includes('sup') || n.includes('paddle')) return 1600;
  }
  if (unit === 'week') {
    if (n.includes('tabla') || n.includes('surfboard')) return 4500;
  }
  if (unit === 'hour') return hourPrice;
  return null;
}

function addItem(prefill = {}) {
  const node = $('itemTemplate').content.firstElementChild.cloneNode(true);
  $('itemsContainer').appendChild(node);
  fillCatalogSelect(node, prefill.catalog_item_id || '');
  if (prefill.category) node.querySelector('.item-category').value = prefill.category;
  if (prefill.item_name) node.querySelector('.item-name').value = prefill.item_name;
  if (prefill.quantity != null) node.querySelector('.item-quantity').value = prefill.quantity;
  if (prefill.unit_price != null) node.querySelector('.item-price').value = prefill.unit_price;
  if (prefill.duration_value != null) node.querySelector('.item-duration-value').value = prefill.duration_value;
  if (prefill.duration_unit) node.querySelector('.item-duration-unit').value = prefill.duration_unit;

  node.querySelector('.item-source').addEventListener('change', (e) => {
    const item = catalogItems.find((i) => i.id === e.target.value);
    node.dataset.catalogItemId = e.target.value;
    if (item) {
      node.querySelector('.item-category').value = item.category;
      node.querySelector('.item-name').value = item.name;
      node.querySelector('.item-price').value = Number(item.default_unit_price || 0).toFixed(2);
      node.querySelector('.item-duration-value').value = 1;
      node.querySelector('.item-duration-unit').value =
        (item.pricing_type === 'hourly' || item.pricing_type === 'tiered') ? 'hour' : 'fixed';
    }
    updateSummary();
  });

  node.querySelector('.item-duration-unit').addEventListener('change', (e) => {
    const item = catalogItems.find((i) => i.id === node.dataset.catalogItemId);
    const name = item?.name || node.querySelector('.item-name').value;
    const hourPrice = item ? Number(item.default_unit_price || 0) : null;
    const p = priceForUnit(name, e.target.value, hourPrice);
    if (p != null) node.querySelector('.item-price').value = Number(p).toFixed(2);
    updateSummary();
  });
  node.querySelector('.item-category').addEventListener('change', (e) => {
    // Productos y NC: siempre manuales. Si cambia la categoría a mano, se desliga del catálogo.
    const source = node.querySelector('.item-source');
    const selected = catalogItems.find((i) => i.id === source.value);
    if (MANUAL_CATEGORIES.includes(e.target.value) || (selected && selected.category !== e.target.value)) {
      source.value = '';
      node.dataset.catalogItemId = '';
    }
    updateSummary();
  });
  node.querySelectorAll('input, select').forEach((el) => el.addEventListener('input', updateSummary));
  node.querySelector('.remove-item').addEventListener('click', () => {
    if (document.querySelectorAll('.item-card').length <= 1) {
      showMessage('La nota necesita al menos un renglón.', 'error');
      return;
    }
    node.remove();
    renumberItems();
    updateSummary();
  });
  renumberItems();
  updateSummary();
  return node;
}
function renumberItems() {
  document.querySelectorAll('.item-card').forEach((card, idx) => {
    card.querySelector('.item-index').textContent = idx + 1;
  });
}
function readItems({ validate = false } = {}) {
  const items = [];
  const cards = [...document.querySelectorAll('.item-card')];
  cards.forEach((card, idx) => {
    const category = card.querySelector('.item-category').value;
    const catalogId = MANUAL_CATEGORIES.includes(category) ? '' : (card.querySelector('.item-source').value || '');
    const itemName = card.querySelector('.item-name').value.trim();
    const quantity = Number(card.querySelector('.item-quantity').value);
    const unitPrice = Number(card.querySelector('.item-price').value);
    const durationRaw = card.querySelector('.item-duration-value').value;
    const durationValue = durationRaw === '' ? null : Number(durationRaw);
    const durationUnit = card.querySelector('.item-duration-unit').value || null;

    if (validate) {
      if (!itemName) throw new Error(`Falta el concepto del renglón ${idx + 1}.`);
      if (!Number.isInteger(quantity) || quantity <= 0) throw new Error(`La cantidad del renglón ${idx + 1} debe ser un número entero: 1, 2, 3...`);
      if (!Number.isFinite(unitPrice) || unitPrice < 0) throw new Error(`El precio del renglón ${idx + 1} debe ser cero o mayor.`);
      if (durationValue === null || !Number.isFinite(durationValue) || durationValue <= 0 || !durationUnit) {
        throw new Error(`En el renglón ${idx + 1} el tiempo que se cobra es obligatorio. Ejemplo: 1 hora. En precio fijo deja 1.`);
      }
    }
    const lineTotal = round2((Number.isFinite(quantity) ? quantity : 0) * (Number.isFinite(durationValue) && durationValue > 0 ? durationValue : 0) * (Number.isFinite(unitPrice) ? unitPrice : 0));
    const saleDate = $('saleDate') ? $('saleDate').value : '';
    const baseFactor = saleDate >= '2027-01-01' && (category === 'services' || category === 'products') ? 0.63 : 1;
    const commission = round2(lineTotal * baseFactor * (RATES[category] || 0));
    items.push({
      category,
      catalog_item_id: catalogId || null,
      item_name: itemName,
      quantity,
      duration_value: durationValue,
      duration_unit: durationUnit,
      unit_price: round2(unitPrice),
      sort_order: idx + 1,
      _line_total: lineTotal,
      _commission: commission,
      _card: card
    });
  });
  return items;
}
function updateSummary() {
  const items = readItems();
  const byCategory = { services: { sales: 0, commission: 0 }, products: { sales: 0, commission: 0 }, trips: { sales: 0, commission: 0 }, non_commissionable: { sales: 0, commission: 0 } };
  for (const item of items) {
    byCategory[item.category].sales = round2(byCategory[item.category].sales + item._line_total);
    byCategory[item.category].commission = round2(byCategory[item.category].commission + item._commission);
    const unitLabels = { hour: 'hora(s)', day: 'día(s)', week: 'semana(s)', person: 'persona(s)', fixed: 'tour/clase/pieza' };
    item._card.querySelector('.item-subtotal').textContent =
      `Subtotal: ${item.quantity || 0} × ${item.duration_value || 0} ${unitLabels[item.duration_unit] || ''} × ${money.format(item.unit_price || 0)} = ${money.format(item._line_total)}`;
    item._card.querySelector('.item-commission').textContent = item.category === 'non_commissionable'
      ? 'Comisión estimada: $0.00 (NC: no cuenta en ventas ni comisión del cierre)'
      : `Comisión estimada: ${money.format(item._commission)}`;
  }
  const total = round2(Object.values(byCategory).reduce((s, c) => s + c.sales, 0));
  const commission = round2(Object.values(byCategory).reduce((s, c) => s + c.commission, 0));
  const ncTotal = byCategory.non_commissionable.sales;
  const salesThatCount = round2(total - ncTotal);
  const rows = Object.keys(byCategory)
    .filter((cat) => byCategory[cat].sales > 0 || byCategory[cat].commission > 0)
    .map((cat) => `<tr><td>${CATEGORY_LABELS[cat]}</td><td>${money.format(byCategory[cat].sales)}<br><span class="muted">comisión ${money.format(byCategory[cat].commission)}</span></td></tr>`)
    .join('');
  $('summaryLines').innerHTML = `
    <table>
      ${rows || '<tr><td>Sin montos todavía</td><td>$0.00</td></tr>'}
      <tr><th>Total cobrado estimado</th><th>${money.format(total)}</th></tr>
      ${ncTotal > 0 ? `<tr><td>Ventas que cuentan en el cierre (sin NC)</td><td>${money.format(salesThatCount)}</td></tr>` : ''}
      <tr><th>Comisión total estimada</th><th>${money.format(commission)}</th></tr>
      <tr><td>Reparto estimado entre 3</td><td>${money.format(round2(commission / 3))} por persona*</td></tr>
    </table>
    ${ncTotal > 0 ? `<p class="muted small">NC (daño / reparación) por ${money.format(ncTotal)}: sí se cobra al cliente y va en el total de la nota, pero NO cuenta en las ventas ni en la comisión del cierre mensual.</p>` : ''}
    <p class="muted small">*El reparto oficial exacto al centavo lo guarda Supabase entre los perfiles activos.</p>`;
}
function resetNoteForm() {
  editingNoteId = null;
  $('noteForm').reset();
  $('saleDate').value = todayLocalISO();
  $('itemsContainer').innerHTML = '';
  addItem();
  $('editReasonBox').classList.add('hidden');
  $('changeReason').value = '';
  selectedPhotoFile = null;
  for (const id of ['photoInput', 'photoGalleryInput']) { const input = $(id); if (input) input.value = ''; }
  if (photoObjectUrl) URL.revokeObjectURL(photoObjectUrl);
  photoObjectUrl = null;
  $('photoPreview').removeAttribute('src');
  $('photoPreview').classList.add('hidden');
  $('removePhotoBtn').classList.add('hidden');
  $('captureTitle').textContent = 'Captura manual';
  $('saveNoteBtn').textContent = 'Guardar nota';
  updateSummary();
}

/* ---------------- Foto de evidencia ---------------- */
async function compressPhoto(file) {
  try {
    const bitmap = await createImageBitmap(file);
    const max = 1600;
    const scale = Math.min(1, max / Math.max(bitmap.width, bitmap.height));
    if (scale === 1 && file.size < 1500000) return file;
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.82));
    return blob || file;
  } catch { return file; }
}
async function uploadNotePhoto(note) {
  const file = selectedPhotoFile || $('photoInput')?.files?.[0] || $('photoGalleryInput')?.files?.[0];
  if (!file) return null;
  const blob = await compressPhoto(file);
  const safe = String(note.note_number || 'nota').replace(/[^a-zA-Z0-9_-]/g, '');
  const path = `${note.sale_date.slice(0,4)}/${note.sale_date.slice(5,7)}/${safe}-${Date.now()}.jpg`;
  const { error } = await supabaseClient.storage.from('note-photos')
    .upload(path, blob, { contentType: 'image/jpeg', upsert: false });
  if (error) throw new Error(`No se pudo subir la foto de evidencia: ${friendlyError(error)}`);
  return path;
}
async function viewNotePhoto(path) {
  const { data, error } = await supabaseClient.storage.from('note-photos')
    .createSignedUrl(path, 3600);
  if (error || !data?.signedUrl) { showMessage('No se pudo abrir la foto de evidencia.', 'error'); return; }
  window.open(data.signedUrl, '_blank');
}

function notePayload() {
  return {
    note_number: $('noteNumber').value.trim(),
    voucher_number: $('voucherNumber').value.trim() || null,
    customer_name: $('customerName').value.trim() || null,
    sale_date: $('saleDate').value,
    room_number: $('roomNumber').value.trim() || null,
    photo_path: null
  };
}
function validateNoteForm() {
  if (!$('saleDate').value) throw new Error('Falta la fecha de venta.');
  if ($('saleDate').value > todayLocalISO()) {
    // El servidor permite hasta mañana; avisamos sin bloquear fechas de hoy.
    const tomorrow = new Date(); tomorrow.setDate(tomorrow.getDate() + 1);
    const t = new Date(tomorrow.getTime() - tomorrow.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
    if ($('saleDate').value > t) throw new Error('La fecha está demasiado en el futuro. Revisa el día, mes y año.');
  }
  if (!$('noteNumber').value.trim()) throw new Error('Falta el número de nota.');
  const items = readItems({ validate: true });
  if (!items.length) throw new Error('Agrega al menos un renglón.');
  if (items.every((i) => i._line_total === 0)) {
    throw new Error('Todos los renglones están en $0. Revisa cantidades y precios antes de guardar.');
  }
  return items.map(({ _line_total, _commission, _card, ...item }) => item);
}


function compareNoteDateThenNumber(a, b) {
  const da = String(a.sale_date || ''), db = String(b.sale_date || '');
  if (da !== db) return da < db ? -1 : 1;
  return compareNoteNumber(a, b);
}

function compareNoteNumber(a, b) {
  const na = parseInt(String(a.note_number || '').replace(/\D/g, ''), 10);
  const nb = parseInt(String(b.note_number || '').replace(/\D/g, ''), 10);
  const aNum = Number.isFinite(na), bNum = Number.isFinite(nb);
  if (aNum && bNum && na !== nb) return na - nb;
  if (aNum !== bNum) return aNum ? -1 : 1;
  return String(a.note_number || '').localeCompare(String(b.note_number || ''));
}


const MONTH_NAMES = ['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'];
async function loadMonthSummary() {
  const box = $('monthSummary');
  if (!box || !supabaseClient || !currentUser) return;
  try {
    const now = new Date();
    const y = now.getFullYear(), m = now.getMonth();
    const start = `${y}-${String(m+1).padStart(2,'0')}-01`;
    const endDate = new Date(y, m+1, 0);
    const end = `${y}-${String(m+1).padStart(2,'0')}-${String(endDate.getDate()).padStart(2,'0')}`;
    const { data: notes, error } = await supabaseClient.from('notes')
      .select('id, total_amount, total_commission')
      .eq('status','active').gte('sale_date', start).lte('sale_date', end);
    if (error) throw error;
    let nc = 0;
    if (notes?.length) {
      const { data: ncItems, error: ncError } = await supabaseClient.from('note_items')
        .select('line_total').eq('category','non_commissionable')
        .in('note_id', notes.map((n)=>n.id));
      if (ncError) throw ncError;
      nc = (ncItems||[]).reduce((a,i)=>a+Number(i.line_total||0),0);
    }
    const cobrado = (notes||[]).reduce((a,n)=>a+Number(n.total_amount||0),0);
    const ventas = cobrado - nc;
    const comision = (notes||[]).reduce((a,n)=>a+Number(n.total_commission||0),0);
    box.innerHTML = `<strong>${MONTH_NAMES[m]} ${y} al momento:</strong> Ventas <strong>${money.format(ventas)}</strong> · Comisión <strong>${money.format(comision)}</strong> · A cada uno <strong>${money.format(comision/3)}</strong> · ${(notes||[]).length} nota(s) activa(s)${nc>0 ? ` · NC aparte ${money.format(nc)}` : ''}`;
  } catch (e) {
    box.textContent = 'Resumen del mes: no se pudo cargar.';
  }
}

/* ---------------- Notas, búsqueda y evidencias ---------------- */
const NOTE_SELECT = 'id, note_number, voucher_number, customer_name, sale_date, room_number, photo_path, status, total_amount, total_commission, cancellation_reason, created_at, updated_at';
let notesSearchActive = false;
let lastNoteSearch = '';
let notesViewToken = 0;
let evidenceViewToken = 0;

async function fetchNotesPage(limit, onlyWithPhoto = false) {
  const chunkSize = 500;
  const wanted = limit === null ? Infinity : limit;
  let notes = [];
  let total = null;
  let from = 0;
  while (notes.length < wanted) {
    const size = Math.min(chunkSize, wanted - notes.length);
    let query = supabaseClient.from('notes').select(NOTE_SELECT, { count: 'exact' });
    if (onlyWithPhoto) query = query.not('photo_path', 'is', null);
    const { data, error, count } = await query
      .order('sale_date', { ascending: false })
      .order('created_at', { ascending: false })
      .range(from, from + size - 1);
    if (error) throw error;
    if (count !== null && count !== undefined) total = count;
    notes.push(...(data || []));
    if (!data || data.length < size) break;
    from += size;
    if (total !== null && notes.length >= total) break;
  }
  notes.sort((a, b) => compareNoteDateThenNumber(b, a));
  return { notes, total: total === null ? notes.length : total };
}

async function fetchRowsByNoteIds(table, select, ids, orderColumn = null) {
  const rows = [];
  for (let i = 0; i < ids.length; i += 200) {
    let query = supabaseClient.from(table).select(select).in('note_id', ids.slice(i, i + 200));
    if (orderColumn) query = query.order(orderColumn, { ascending: true });
    const { data, error } = await query;
    if (error) throw error;
    rows.push(...(data || []));
  }
  return rows;
}

async function signedPhotoUrls(paths) {
  const uniquePaths = [...new Set((paths || []).filter(Boolean))];
  const urls = {};
  for (let i = 0; i < uniquePaths.length; i += 100) {
    const chunk = uniquePaths.slice(i, i + 100);
    const { data, error } = await supabaseClient.storage.from('note-photos').createSignedUrls(chunk, 3600);
    if (!error && Array.isArray(data)) {
      data.forEach((entry, index) => {
        if (entry?.signedUrl) urls[entry.path || chunk[index]] = entry.signedUrl;
      });
    }
  }
  return urls;
}

function setListControls({ countId, loadMoreId, showAllId, showRecentId, shown, total, limit, noun, loading = false }) {
  const count = $(countId);
  const loadMore = $(loadMoreId);
  const showAll = $(showAllId);
  const showRecent = $(showRecentId);
  if (count) {
    count.textContent = loading
      ? 'Cargando…'
      : (total === null ? '' : `Mostrando ${shown} de ${total} ${noun}.`);
  }
  const hasMore = total !== null && shown < total;
  if (loadMore) { loadMore.classList.toggle('hidden', !hasMore); loadMore.disabled = loading; }
  if (showAll) { showAll.classList.toggle('hidden', !hasMore); showAll.disabled = loading; }
  if (showRecent) {
    showRecent.classList.toggle('hidden', !(limit === null || (limit !== null && limit > NOTES_PAGE_SIZE)));
    showRecent.disabled = loading;
  }
}

function updateNotesControls(loading = false) {
  if (notesSearchActive) {
    const count = $('notesCount');
    if (count) count.textContent = loading ? 'Buscando…' : `Resultado de la búsqueda «${lastNoteSearch}»: ${notesCache.length} nota(s) encontrada(s).`;
    ['loadMoreNotesBtn', 'showAllNotesBtn'].forEach((id) => $(id)?.classList.add('hidden'));
    const back = $('showRecentNotesBtn');
    if (back) { back.textContent = 'Volver a notas recientes'; back.classList.remove('hidden'); back.disabled = loading; }
    return;
  }
  const back = $('showRecentNotesBtn');
  if (back) back.textContent = 'Volver a las 50 recientes';
  setListControls({
    countId: 'notesCount', loadMoreId: 'loadMoreNotesBtn', showAllId: 'showAllNotesBtn',
    showRecentId: 'showRecentNotesBtn', shown: notesCache.length, total: notesTotal,
    limit: notesLimit, noun: 'notas', loading
  });
}

function updateEvidenceControls(shown, loading = false) {
  setListControls({
    countId: 'evidenceCount', loadMoreId: 'loadMoreEvidenceBtn', showAllId: 'showAllEvidenceBtn',
    showRecentId: 'showRecentEvidenceBtn', shown, total: evidenceTotal,
    limit: evidenceLimit, noun: 'evidencias', loading
  });
}

async function renderNoteCards(notes, { showPhotoThumb = false } = {}) {
  const ids = notes.map((n) => n.id);
  const [items, shares, profilesRes, photoUrls] = await Promise.all([
    fetchRowsByNoteIds('note_items',
      'id, note_id, category, catalog_item_id, item_name, quantity, duration_value, duration_unit, unit_price, line_total, commission_rate, commission_amount, sort_order',
      ids, 'sort_order'),
    fetchRowsByNoteIds('note_commission_shares', 'note_id, profile_id, share_amount', ids),
    supabaseClient.from('profiles').select('id, display_name, role, is_active'),
    showPhotoThumb ? signedPhotoUrls(notes.map((n) => n.photo_path)) : Promise.resolve({})
  ]);
  if (profilesRes.error) throw profilesRes.error;
  const itemsByNote = groupBy(items, 'note_id');
  const sharesByNote = groupBy(shares, 'note_id');
  const profileNames = Object.fromEntries((profilesRes.data || []).map((p) => [p.id, p.display_name]));

  const html = notes.map((note) => {
    const noteItems = itemsByNote[note.id] || [];
    const noteShares = sharesByNote[note.id] || [];
    const cancelled = note.status === 'cancelled';
    const photoUrl = note.photo_path ? photoUrls[note.photo_path] : null;
    return `
    <article class="note-card ${cancelled ? 'cancelled' : ''}">
      <div class="note-head">
        <div>
          <strong>Nota ${escapeHtml(note.note_number)}</strong>
          <span class="badge ${cancelled ? 'cancelled' : ''}">${cancelled ? 'Cancelada' : 'Activa'}</span>${noteItems.some((i) => i.category === 'non_commissionable') ? ' <span class="badge">NC</span>' : ''}<br>
          <span class="muted">${escapeHtml(note.sale_date)}${note.voucher_number ? ` · Folio hotel ${escapeHtml(note.voucher_number)}` : ''}${note.room_number ? ` · Room ${escapeHtml(note.room_number)}` : ''}${note.customer_name ? ` · ${escapeHtml(note.customer_name)}` : ''}</span>
        </div>
        <div><strong>${money.format(Number(note.total_amount || 0))}</strong><br>
        <span class="muted">Comisión ${money.format(Number(note.total_commission || 0))}</span></div>
      </div>
      ${noteItems.length ? `<ul>${noteItems.map((i) => `<li>${escapeHtml(i.quantity)} × ${escapeHtml(i.item_name)} — ${money.format(Number(i.line_total || 0))} <span class="muted">(${CATEGORY_LABELS[i.category] || i.category}; comisión ${money.format(Number(i.commission_amount || 0))})</span></li>`).join('')}</ul>` : ''}
      ${noteShares.length ? `<p class="small"><strong>Reparto:</strong> ${noteShares.map((s) => `${escapeHtml(profileNames[s.profile_id] || 'Perfil')}: ${money.format(Number(s.share_amount || 0))}`).join(' · ')}</p>` : ''}
      ${cancelled && note.cancellation_reason ? `<p class="small"><strong>Motivo de cancelación:</strong> ${escapeHtml(note.cancellation_reason)}</p>` : ''}
      ${showPhotoThumb && photoUrl ? `<img class="note-photo" src="${escapeHtml(photoUrl)}" alt="Foto de evidencia de la nota ${escapeHtml(note.note_number)}" loading="lazy">` : ''}
      ${showPhotoThumb && note.photo_path && !photoUrl ? '<p class="muted">La foto de evidencia está guardada; ábrela con el botón de abajo.</p>' : ''}
      ${showPhotoThumb && !note.photo_path ? '<p class="muted">Esta nota no tiene foto de evidencia guardada.</p>' : ''}
      ${note.photo_path ? `<div class="note-actions"><button type="button" class="secondary" data-view-photo="${escapeHtml(note.photo_path)}">📷 Ver foto de evidencia</button></div>` : ''}
      ${!cancelled ? `<div class="note-actions">
        <button type="button" class="secondary" data-edit-note="${note.id}">Corregir</button>
        <button type="button" class="danger-outline" data-cancel-note="${note.id}">Cancelar nota</button>
      </div>` : ''}
    </article>`;
  }).join('');
  return { html, itemsByNote };
}

function attachNoteCardListeners(container, itemsByNote) {
  container.querySelectorAll('[data-edit-note]').forEach((btn) => btn.addEventListener('click', () => startEdit(btn.dataset.editNote, itemsByNote)));
  container.querySelectorAll('[data-view-photo]').forEach((btn) => btn.addEventListener('click', () => viewNotePhoto(btn.dataset.viewPhoto)));
  container.querySelectorAll('[data-cancel-note]').forEach((btn) => btn.addEventListener('click', () => cancelNote(btn.dataset.cancelNote)));
}

async function loadNotes() {
  if (!supabaseClient || !currentUser) return;
  const token = ++notesViewToken;
  notesSearchActive = false;
  lastNoteSearch = '';
  const list = $('notesList');
  if (!notesCache.length) list.innerHTML = '<p class="muted">Cargando notas…</p>';
  updateNotesControls(true);
  try {
    const { notes, total } = await fetchNotesPage(notesLimit, false);
    if (token !== notesViewToken) return;
    notesCache = notes;
    notesTotal = total;
    if (!notesCache.length) {
      list.innerHTML = '<p class="muted">Todavía no hay notas capturadas.</p>';
      updateNotesControls();
      return;
    }
    const { html, itemsByNote } = await renderNoteCards(notesCache);
    if (token !== notesViewToken) return;
    list.innerHTML = html;
    attachNoteCardListeners(list, itemsByNote);
    updateNotesControls();
  } catch (error) {
    if (token !== notesViewToken) return;
    if (!notesCache.length) {
      list.innerHTML = `<div class="alert danger">No se pudieron cargar las notas: ${escapeHtml(friendlyError(error))}</div>`;
    } else {
      showMessage(`No se pudieron cargar más notas: ${friendlyError(error)}`, 'error');
    }
    updateNotesControls();
  }
}

function noteNumberCandidates(raw) {
  const value = String(raw || '').trim();
  const candidates = new Set([value, value.toUpperCase(), value.toLowerCase()]);
  if (/^\d+$/.test(value)) {
    const stripped = value.replace(/^0+(?=\d)/, '');
    candidates.add(stripped);
    candidates.add(stripped.padStart(4, '0'));
    candidates.add(value.padStart(4, '0'));
  }
  return [...candidates].filter(Boolean);
}

async function searchNoteByNumber(raw) {
  if (!supabaseClient || !currentUser) return;
  const value = String(raw || '').trim();
  if (!value) { showMessage('Escribe el número de la nota que quieres buscar.', 'error'); return; }
  const token = ++notesViewToken;
  notesSearchActive = true;
  lastNoteSearch = value;
  const list = $('notesList');
  list.innerHTML = `<p class="muted">Buscando la nota ${escapeHtml(value)}…</p>`;
  updateNotesControls(true);
  try {
    const { data, error } = await supabaseClient.from('notes').select(NOTE_SELECT)
      .in('note_number', noteNumberCandidates(value))
      .order('sale_date', { ascending: false })
      .order('created_at', { ascending: false })
      .limit(100);
    if (error) throw error;
    if (token !== notesViewToken) return;
    notesCache = (data || []).slice().sort((a, b) => compareNoteDateThenNumber(b, a));
    if (!notesCache.length) {
      list.innerHTML = `<div class="alert danger">No se encontró ninguna nota con el número «${escapeHtml(value)}». Revisa el número; también puedes escribirlo sin ceros, por ejemplo 96 en vez de 0096.</div>`;
      updateNotesControls();
      list.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }
    const { html, itemsByNote } = await renderNoteCards(notesCache, { showPhotoThumb: true });
    if (token !== notesViewToken) return;
    list.innerHTML = html;
    attachNoteCardListeners(list, itemsByNote);
    updateNotesControls();
    list.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (error) {
    if (token !== notesViewToken) return;
    notesCache = [];
    list.innerHTML = `<div class="alert danger">No se pudo buscar la nota: ${escapeHtml(friendlyError(error))}</div>`;
    updateNotesControls();
  }
}

async function loadEvidences() {
  if (!supabaseClient || !currentUser) return;
  const token = ++evidenceViewToken;
  const list = $('evidenceList');
  if (!list) return;
  if (!list.children.length) list.innerHTML = '<p class="muted">Cargando evidencias…</p>';
  updateEvidenceControls(list.querySelectorAll('.evidence-card').length, true);
  try {
    const { notes, total } = await fetchNotesPage(evidenceLimit, true);
    if (token !== evidenceViewToken) return;
    evidenceTotal = total;
    if (!notes.length) {
      list.innerHTML = '<p class="muted">Todavía no hay notas con foto de evidencia.</p>';
      updateEvidenceControls(0);
      return;
    }
    const photoUrls = await signedPhotoUrls(notes.map((n) => n.photo_path));
    if (token !== evidenceViewToken) return;
    list.innerHTML = `<div class="evidence-grid">${notes.map((note) => {
      const photoUrl = photoUrls[note.photo_path];
      const cancelled = note.status === 'cancelled';
      return `
      <article class="evidence-card ${cancelled ? 'cancelled' : ''}">
        ${photoUrl
          ? `<img class="evidence-photo" src="${escapeHtml(photoUrl)}" alt="Foto de evidencia de la nota ${escapeHtml(note.note_number)}" loading="lazy" data-view-photo="${escapeHtml(note.photo_path)}">`
          : '<div class="evidence-photo evidence-missing">Foto guardada<br>Ábrela con el botón</div>'}
        <div class="evidence-info">
          <strong>Nota ${escapeHtml(note.note_number)}</strong>
          <span class="badge ${cancelled ? 'cancelled' : ''}">${cancelled ? 'Cancelada' : 'Activa'}</span><br>
          <span class="muted">${escapeHtml(note.sale_date)}${note.voucher_number ? ` · Folio ${escapeHtml(note.voucher_number)}` : ''}${note.room_number ? ` · Room ${escapeHtml(note.room_number)}` : ''}</span><br>
          <strong>${money.format(Number(note.total_amount || 0))}</strong>
          <div class="note-actions">
            <button type="button" class="secondary" data-view-photo="${escapeHtml(note.photo_path)}">📷 Abrir foto</button>
            <button type="button" class="secondary" data-open-note="${escapeHtml(note.note_number)}">Ver nota completa</button>
          </div>
        </div>
      </article>`;
    }).join('')}</div>`;
    list.querySelectorAll('[data-view-photo]').forEach((el) => el.addEventListener('click', () => viewNotePhoto(el.dataset.viewPhoto)));
    list.querySelectorAll('[data-open-note]').forEach((btn) => btn.addEventListener('click', () => {
      const input = $('noteSearchInput');
      if (input) input.value = btn.dataset.openNote;
      switchTab('notes');
      searchNoteByNumber(btn.dataset.openNote);
    }));
    updateEvidenceControls(notes.length);
  } catch (error) {
    if (token !== evidenceViewToken) return;
    list.innerHTML = `<div class="alert danger">No se pudieron cargar las evidencias: ${escapeHtml(friendlyError(error))}</div>`;
    updateEvidenceControls(0);
  }
}
function groupBy(rows, key) {
  return rows.reduce((acc, row) => { (acc[row[key]] ||= []).push(row); return acc; }, {});
}
function startEdit(noteId, itemsByNote) {
  const note = notesCache.find((n) => n.id === noteId);
  if (!note) return;
  editingNoteId = noteId;
  $('saleDate').value = note.sale_date;
  $('noteNumber').value = note.note_number || '';
  $('voucherNumber').value = note.voucher_number || '';
  $('roomNumber').value = note.room_number || '';
  $('customerName').value = note.customer_name || '';
  $('itemsContainer').innerHTML = '';
  const items = itemsByNote[noteId] || [];
  if (items.length) items.forEach((i) => addItem(i)); else addItem();
  $('editReasonBox').classList.remove('hidden');
  $('changeReason').value = '';
  selectedPhotoFile = null;
  for (const id of ['photoInput', 'photoGalleryInput']) { const input = $(id); if (input) input.value = ''; }
  if (photoObjectUrl) URL.revokeObjectURL(photoObjectUrl);
  photoObjectUrl = null;
  $('photoPreview').removeAttribute('src');
  $('photoPreview').classList.add('hidden');
  $('removePhotoBtn').classList.add('hidden');
  $('captureTitle').textContent = `Corregir nota ${note.note_number}`;
  $('saveNoteBtn').textContent = 'Guardar corrección';
  switchTab('capture');
  showMessage('Estás corrigiendo una nota existente. Escribe el motivo de la corrección antes de guardar; quedará en el historial.', 'info');
}
async function cancelNote(noteId) {
  const note = notesCache.find((n) => n.id === noteId);
  const reason = window.prompt(`Motivo para cancelar la nota ${note?.note_number || ''}:`);
  if (reason === null) return;
  if (!reason.trim()) { showMessage('Para cancelar debes escribir un motivo.', 'error'); return; }
  if (!window.confirm(`¿Seguro que quieres cancelar la nota ${note?.note_number || ''}? Quedará en historial y no contará en el cierre.`)) return;
  try {
    const { data, error } = await supabaseClient.rpc('ssm2_cancel_note', {
      p_note_id: noteId,
      p_cancellation_reason: reason.trim()
    });
    if (error) throw error;
    showMessage(`Nota ${data.note_number} cancelada.${data.requires_new_closure_version ? ' Ojo: ese mes ya tenía cierre; habrá que generar una versión nueva.' : ''}`, 'success');
    if (editingNoteId === noteId) resetNoteForm();
    if (notesSearchActive && lastNoteSearch) await searchNoteByNumber(lastNoteSearch); else await loadNotes();
    loadMonthSummary();
  } catch (error) {
    showMessage(`No se pudo cancelar: ${friendlyError(error)}`, 'error');
  }
}

/* ---------------- Cierre mensual ---------------- */
/* EXPORT_XLSX_START */
const MONTH_SHORT = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];

function escapeXml(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
    .replace(/[&<>'"]/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&apos;', '"': '&quot;'
    }[c]));
}
function formatPlainNumber(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '0';
  return Number.isInteger(n) ? String(n) : String(round2(n)).replace(/\.?0+$/, '');
}
function formatConcept(items) {
  const unitSingular = { hour: 'hora', day: 'día', week: 'semana', person: 'persona' };
  const unitPlural = { hour: 'horas', day: 'días', week: 'semanas', person: 'personas' };
  return [...(items || [])]
    .sort((a, b) => Number(a.sort_order || 0) - Number(b.sort_order || 0))
    .map((item) => {
      const quantity = formatPlainNumber(item.quantity || 0);
      const name = String(item.item_name || '').trim();
      const duration = Number(item.duration_value);
      let suffix = '';
      if (item.duration_unit && item.duration_unit !== 'fixed' && Number.isFinite(duration) && duration > 0) {
        const unit = duration === 1 ? unitSingular[item.duration_unit] : unitPlural[item.duration_unit];
        if (unit) suffix = ` x ${formatPlainNumber(duration)} ${unit}`;
      }
      const prefix = item.category === 'non_commissionable' ? 'NC ' : '';
      return `${prefix}${quantity} x ${name}${suffix}`;
    })
    .filter((text) => text.trim())
    .join(' + ');
}
const XLSX_STYLE = { title: 1, header: 2, money: 3, total: 4, date: 5, concept: 6 };

function xlsxTextCell(ref, value, style = 0) {
  const text = String(value ?? '');
  if (!text) return `<c r="${ref}" s="${style}"/>`;
  return `<c r="${ref}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(text)}</t></is></c>`;
}
function xlsxNumberCell(ref, value, style = XLSX_STYLE.money, formula = '') {
  const n = Number(value);
  const cached = Number.isFinite(n) ? n : 0;
  return `<c r="${ref}" s="${style}">${formula ? `<f>${escapeXml(formula)}</f>` : ''}<v>${cached}</v></c>`;
}
function excelDateSerial(isoDate) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(isoDate || ''));
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utc = Date.UTC(year, month - 1, day);
  const check = new Date(utc);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
  // Excel cuenta los días desde el 30-dic-1899 (con su histórico error de 1900 incluido).
  return Math.round((utc - Date.UTC(1899, 11, 30)) / 86400000);
}
function xlsxDateCell(ref, isoDate) {
  const serial = excelDateSerial(isoDate);
  if (serial === null) return xlsxTextCell(ref, isoDate || '');
  return `<c r="${ref}" s="${XLSX_STYLE.date}"><v>${serial}</v></c>`;
}

let crc32Table = null;
function crc32(bytes) {
  if (!crc32Table) {
    crc32Table = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      crc32Table[n] = c >>> 0;
    }
  }
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = crc32Table[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}
function dosDateTime(date = new Date()) {
  const year = Math.min(2107, Math.max(1980, date.getFullYear()));
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()
  };
}
// ZIP mínimo sin compresión (método store): suficiente para un .xlsx real,
// que es un paquete OOXML. Sin librerías nuevas.
function zipStore(files) {
  const encoder = new TextEncoder();
  const chunks = [];
  const central = [];
  const stamp = dosDateTime();
  let offset = 0;

  for (const file of files) {
    const nameBytes = encoder.encode(file.name);
    const data = encoder.encode(file.content);
    const crc = crc32(data);

    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true); // versión necesaria
    local.setUint16(6, 0x0800, true); // nombres en UTF-8
    local.setUint16(8, 0, true); // store
    local.setUint16(10, stamp.time, true);
    local.setUint16(12, stamp.date, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, data.length, true);
    local.setUint32(22, data.length, true);
    local.setUint16(26, nameBytes.length, true);
    local.setUint16(28, 0, true);
    chunks.push(new Uint8Array(local.buffer), nameBytes, data);

    const dir = new DataView(new ArrayBuffer(46));
    dir.setUint32(0, 0x02014b50, true);
    dir.setUint16(4, 20, true); // versión que lo creó
    dir.setUint16(6, 20, true);
    dir.setUint16(8, 0x0800, true);
    dir.setUint16(10, 0, true);
    dir.setUint16(12, stamp.time, true);
    dir.setUint16(14, stamp.date, true);
    dir.setUint32(16, crc, true);
    dir.setUint32(20, data.length, true);
    dir.setUint32(24, data.length, true);
    dir.setUint16(28, nameBytes.length, true);
    dir.setUint32(42, offset, true);
    central.push(new Uint8Array(dir.buffer), nameBytes);

    offset += 30 + nameBytes.length + data.length;
  }

  const centralSize = central.reduce((sum, chunk) => sum + chunk.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);

  const all = [...chunks, ...central, new Uint8Array(end.buffer)];
  const totalLength = all.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(totalLength);
  let pos = 0;
  for (const chunk of all) { out.set(chunk, pos); pos += chunk.length; }
  return out;
}

function buildClosureXlsx({ year, month, notes, itemsByNote }) {
  const monthShort = MONTH_SHORT[month - 1] || '';
  const sheetName = `${monthShort}${year}`;
  const title = `Comisiones mes ${monthShort}${String(year).slice(-2)}`;
  const headers = [
    'Numero de Nota (B)', 'Numero de cupon dreams/secrets', 'Fecha', 'monto',
    'Comision', 'Concepto', 'Room', 'Total venta', 'Total comision', '/3',
    'NC no comisionable'
  ];
  const widths = [19, 26, 13, 15, 15, 62, 12, 16, 17, 14, 18];
  const columns = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K'];
  const firstDataRow = 3;
  const lastDataRow = firstDataRow + Math.max(notes.length, 1) - 1;
  const totalsRow = 4; // Como en el Excel de Tony: totales arriba, en la segunda fila de datos.
  const expandedRows = Math.max(lastDataRow, totalsRow);
  // NC (daño/reparación) se cobra pero NO es venta: va en la columna K
  // y el Total venta (H) lo resta. D sigue siendo lo cobrado al cliente.
  const ncByNote = {};
  for (const [noteId, noteItems] of Object.entries(itemsByNote || {})) {
    ncByNote[noteId] = round2((noteItems || [])
      .filter((i) => i.category === 'non_commissionable')
      .reduce((sum, i) => sum + Number(i.line_total || 0), 0));
  }
  const totalNc = round2(Object.values(ncByNote).reduce((sum, v) => sum + v, 0));
  const totalSales = round2(notes.reduce((sum, n) => sum + Number(n.total_amount || 0), 0) - totalNc);
  const totalCommission = round2(notes.reduce((sum, n) => sum + Number(n.total_commission || 0), 0));

  const rows = [];
  rows.push(`<row r="1" ht="24" customHeight="1">${xlsxTextCell('A1', title, XLSX_STYLE.title)}</row>`);
  rows.push(`<row r="2" ht="34" customHeight="1">${headers.map((h, i) => xlsxTextCell(`${columns[i]}2`, h, XLSX_STYLE.header)).join('')}</row>`);

  for (let rowNumber = firstDataRow; rowNumber <= expandedRows; rowNumber += 1) {
    const note = notes[rowNumber - firstDataRow];
    const concept = note ? formatConcept(itemsByNote[note.id] || []) : '';
    const cells = note ? [
      xlsxTextCell(`A${rowNumber}`, note.note_number || ''),
      xlsxTextCell(`B${rowNumber}`, note.voucher_number || ''),
      xlsxDateCell(`C${rowNumber}`, note.sale_date),
      xlsxNumberCell(`D${rowNumber}`, note.total_amount),
      xlsxNumberCell(`E${rowNumber}`, note.total_commission),
      xlsxTextCell(`F${rowNumber}`, concept, XLSX_STYLE.concept),
      xlsxTextCell(`G${rowNumber}`, note.room_number || ''),
      xlsxNumberCell(`K${rowNumber}`, ncByNote[note.id] || 0)
    ] : columns.slice(0, 7).map((col) => `<c r="${col}${rowNumber}"/>`);

    if (rowNumber === totalsRow) {
      // H = cobrado (D) menos NC (K): las reparaciones no inflan ventas.
      cells.push(
        xlsxNumberCell(`H${totalsRow}`, totalSales, XLSX_STYLE.total, `SUM(D${firstDataRow}:D${lastDataRow})-SUM(K${firstDataRow}:K${lastDataRow})`),
        xlsxNumberCell(`I${totalsRow}`, totalCommission, XLSX_STYLE.total, `SUM(E${firstDataRow}:E${lastDataRow})`),
        xlsxNumberCell(`J${totalsRow}`, round2(totalCommission / 3), XLSX_STYLE.total, `I${totalsRow}/3`)
      );
      if (!note) cells.push(xlsxNumberCell(`K${totalsRow}`, totalNc, XLSX_STYLE.total, `SUM(K${firstDataRow}:K${lastDataRow})`));
    }
    const height = concept.length > 72 ? ' ht="30" customHeight="1"' : '';
    rows.push(`<row r="${rowNumber}"${height}>${cells.join('')}</row>`);
  }

  const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<dimension ref="A1:K${expandedRows}"/>
<sheetViews><sheetView workbookViewId="0"><pane ySplit="2" topLeftCell="A3" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A3" sqref="A3"/></sheetView></sheetViews>
<sheetFormatPr defaultRowHeight="15"/>
<cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>
<sheetData>${rows.join('')}</sheetData>
<mergeCells count="1"><mergeCell ref="A1:K1"/></mergeCells>
<pageMargins left="0.4" right="0.4" top="0.5" bottom="0.5" header="0.3" footer="0.3"/>
</worksheet>`;

  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<numFmts count="1"><numFmt numFmtId="164" formatCode="dd/mm/yyyy"/></numFmts>
<fonts count="4">
<font><sz val="11"/><name val="Calibri"/></font>
<font><b/><sz val="15"/><name val="Calibri"/></font>
<font><b/><sz val="11"/><name val="Calibri"/></font>
<font><b/><sz val="11"/><name val="Calibri"/></font>
</fonts>
<fills count="4">
<fill><patternFill patternType="none"/></fill>
<fill><patternFill patternType="gray125"/></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FFDCEBEE"/><bgColor rgb="FFDCEBEE"/></patternFill></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FFFFF4D6"/><bgColor rgb="FFFFF4D6"/></patternFill></fill>
</fills>
<borders count="2">
<border><left/><right/><top/><bottom/><diagonal/></border>
<border><left/><right/><top/><bottom style="thin"><color auto="1"/></bottom><diagonal/></border>
</borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="7">
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>
<xf numFmtId="0" fontId="2" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
<xf numFmtId="4" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
<xf numFmtId="4" fontId="3" fillId="3" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1"/>
<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>
</cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<workbookViews><workbookView/></workbookViews>
<sheets><sheet name="${escapeXml(sheetName)}" sheetId="1" r:id="rId1"/></sheets>
<calcPr calcId="191029" fullCalcOnLoad="1"/>
</workbook>`;

  return zipStore([
    {
      name: '[Content_Types].xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`
    },
    {
      name: '_rels/.rels',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`
    },
    { name: 'xl/workbook.xml', content: workbookXml },
    {
      name: 'xl/_rels/workbook.xml.rels',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`
    },
    { name: 'xl/worksheets/sheet1.xml', content: sheetXml },
    { name: 'xl/styles.xml', content: stylesXml }
  ]);
}
/* EXPORT_XLSX_END */

async function downloadClosureXlsx() {
  clearMessage();
  if (currentProfile?.role !== 'admin') {
    showMessage('Solo el administrador puede descargar el Excel del cierre mensual.', 'error');
    return;
  }
  const value = $('closureMonth').value;
  if (!/^\d{4}-\d{2}$/.test(value)) {
    showMessage('Elige primero el mes que quieres exportar.', 'error');
    return;
  }
  const [year, month] = value.split('-').map(Number);
  const start = `${year}-${String(month).padStart(2, '0')}-01`;
  const next = month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, '0')}-01`;
  const btn = $('downloadClosureXlsxBtn');
  btn.disabled = true;
  try {
    const { data: notes, error } = await supabaseClient
      .from('notes')
      .select('id, note_number, voucher_number, sale_date, room_number, status, total_amount, total_commission, created_at')
      .eq('status', 'active')
      .gte('sale_date', start)
      .lt('sale_date', next)
      .order('sale_date', { ascending: true })
      .order('created_at', { ascending: true });
    if (error) throw error;
    if (!notes?.length) {
      showMessage(`No hay notas activas en ${MONTH_SHORT[month - 1]} ${year}; no se descargó ningún archivo.`, 'info');
      return;
    }
    const { data: items, error: itemsError } = await supabaseClient
      .from('note_items')
      .select('id, note_id, category, item_name, quantity, duration_value, duration_unit, line_total, sort_order')
      .in('note_id', notes.map((n) => n.id))
      .order('sort_order', { ascending: true });
    if (itemsError) throw itemsError;

    notes.sort(compareNoteDateThenNumber);
    const xlsx = buildClosureXlsx({ year, month, notes, itemsByNote: groupBy(items || [], 'note_id') });
    const blob = new Blob([xlsx], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `comisiones-${MONTH_SHORT[month - 1]}${year}.xlsx`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showMessage(`Excel descargado: ${notes.length} nota(s) activa(s) de ${MONTH_SHORT[month - 1]} ${year}. Las canceladas quedaron fuera.`, 'success');
  } catch (error) {
    showMessage(`No se pudo descargar el Excel: ${friendlyError(error)}`, 'error');
  } finally {
    btn.disabled = false;
  }
}

function renderClosure(data) {
  const core = data.snapshot?.core || {};
  const sales = core.sales_by_category || {};
  const commissions = core.commission_by_category || {};
  const shares = core.commission_shares_by_profile || [];
  const ncTotal = Number(core.non_commissionable_total ?? sales.non_commissionable ?? 0);
  $('closureResult').innerHTML = `
    <div class="kpis">
      <div class="kpi">Periodo<strong>${escapeHtml(data.period_start)} a ${escapeHtml(data.period_end)}</strong></div>
      <div class="kpi">Versión<strong>${escapeHtml(data.version_number)}${data.already_existed ? ' (ya existía)' : ''}</strong></div>
      <div class="kpi">Ventas<strong>${money.format(Number(data.total_sales || 0))}</strong></div>
      <div class="kpi">Comisión total<strong>${money.format(Number(data.total_commissions || 0))}</strong></div>
      <div class="kpi">Notas activas<strong>${escapeHtml(core.note_count ?? '—')}</strong></div>
      <div class="kpi">Notas canceladas<strong>${escapeHtml(core.cancelled_note_count ?? '—')}</strong></div>
      ${ncTotal > 0 ? `<div class="kpi">NC daño / reparación (no cuenta en ventas)<strong>${money.format(ncTotal)}</strong></div>` : ''}
    </div>
    <div class="summary">
      <h3>Por categoría</h3>
      <table>
        <tr><td>${CATEGORY_LABELS.services}</td><td>${money.format(Number(sales.services || 0))}<br><span class="muted">comisión ${money.format(Number(commissions.services || 0))}</span></td></tr>
        <tr><td>${CATEGORY_LABELS.products}</td><td>${money.format(Number(sales.products || 0))}<br><span class="muted">comisión ${money.format(Number(commissions.products || 0))}</span></td></tr>
        <tr><td>${CATEGORY_LABELS.trips}</td><td>${money.format(Number(sales.trips || 0))}<br><span class="muted">comisión ${money.format(Number(commissions.trips || 0))}</span></td></tr>
        ${ncTotal > 0 ? `<tr><td>${CATEGORY_LABELS.non_commissionable}</td><td>${money.format(ncTotal)}<br><span class="muted">comisión $0.00 · no cuenta en ventas</span></td></tr>` : ''}
      </table>
      <h3>Reparto por persona</h3>
      ${shares.length ? `<table>${shares.map((s) => `<tr><td>${escapeHtml(s.display_name)}</td><td>${money.format(Number(s.share_total || 0))}</td></tr>`).join('')}</table>` : '<p class="muted">Sin reparto en este periodo.</p>'}
    </div>
    <details><summary>Ver snapshot completo (JSON)</summary><pre>${escapeHtml(JSON.stringify(data.snapshot || data, null, 2))}</pre></details>`;
}


/* ---------------- Forecast de olas: Punta Burros ---------------- */
/* Forecast: presentación nueva integrada en la pestaña (forecast.html?embed=1),
   se carga al abrir la pestaña en switchTab. La vista vieja de Punta Burros se reemplazó el 28-dic-2026. */

/* ---------------- Navegación ---------------- */
function switchTab(name) {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('hidden', p.id !== `tab-${name}`));
  loadMonthSummary();
  if (name === 'forecast') { const frame = $('forecastFrame'); if (frame && !frame.getAttribute('src')) frame.src = frame.dataset.src; }
  if (name === 'notes' && !notesSearchActive) loadNotes().catch((e) => showMessage(friendlyError(e), 'error'));
  if (name === 'evidences') loadEvidences().catch((e) => showMessage(friendlyError(e), 'error'));
}

/* ---------------- Eventos ---------------- */
document.querySelectorAll('.tab').forEach((tab) => tab.addEventListener('click', () => switchTab(tab.dataset.tab)));

$('configForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  clearMessage();
  try {
    const cfg = validateConfig($('projectUrl').value.trim(), $('anonKey').value);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
    initSupabase(cfg);
    await refreshSession();
    showMessage(currentUser ? 'Conexión guardada. Ya estás dentro.' : 'Conexión guardada. Ahora inicia sesión.', 'success');
  } catch (error) {
    showMessage(friendlyError(error), 'error');
  }
});
$('clearConfigBtn').addEventListener('click', async () => {
  if (supabaseClient) await supabaseClient.auth.signOut().catch(() => {});
  localStorage.removeItem(STORAGE_KEY);
  supabaseClient = null; currentUser = null; currentProfile = null;
  $('projectUrl').value = ''; $('anonKey').value = '';
  await refreshSession();
  showMessage('Configuración borrada de este navegador.', 'success');
});
$('changeConfigBtn').addEventListener('click', () => {
  $('configSection').classList.remove('hidden');
  $('configSection').scrollIntoView({ behavior: 'smooth' });
  showMessage('Puedes actualizar la Project URL y la clave pública. Nunca pegues service_role.', 'info');
});

$('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  clearMessage();
  const btn = e.submitter; btn.disabled = true;
  try {
    const { error } = await supabaseClient.auth.signInWithPassword({
      email: $('loginEmail').value.trim(),
      password: $('loginPassword').value
    });
    if (error) throw error;
    $('loginPassword').value = '';
    await refreshSession();
    showMessage(`Hola, ${currentProfile.display_name}. Listo para capturar.`, 'success');
  } catch (error) {
    showMessage(friendlyError(error), 'error');
  } finally { btn.disabled = false; }
});
$('logoutBtn').addEventListener('click', async () => {
  await supabaseClient.auth.signOut();
  currentUser = null; currentProfile = null;
  resetNoteForm();
  await refreshSession();
  showMessage('Sesión cerrada.', 'success');
});

$('addItemBtn').addEventListener('click', () => addItem());
$('resetFormBtn').addEventListener('click', () => { resetNoteForm(); clearMessage(); });

$('noteForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  clearMessage();
  const btn = $('saveNoteBtn'); btn.disabled = true;
  try {
    const items = validateNoteForm();
    const note = notePayload();
    const uploadedPhotoPath = await uploadNotePhoto(note);
    let data;
    if (editingNoteId) {
      const reason = $('changeReason').value.trim();
      if (!reason) throw new Error('Para corregir una nota debes indicar el motivo.');
      // Sin foto nueva no se manda photo_path: el servidor conserva la actual.
      const { photo_path, ...noteWithoutPhoto } = note;
      if (uploadedPhotoPath) noteWithoutPhoto.photo_path = uploadedPhotoPath;
      const res = await supabaseClient.rpc('ssm2_update_note', {
        p_note_id: editingNoteId,
        p_note: noteWithoutPhoto,
        p_items: items,
        p_change_reason: reason
      });
      if (res.error) throw res.error;
      data = res.data;
      showMessage(`Nota ${data.note_number} corregida. Total oficial ${money.format(Number(data.total_amount))}; comisión oficial ${money.format(Number(data.total_commission))}.${data.requires_new_closure_version ? ' Ese mes ya tenía cierre: genera una versión nueva.' : ''}`, 'success');
    } else {
      note.photo_path = uploadedPhotoPath;
      const res = await supabaseClient.rpc('ssm2_create_note', {
        p_note: note,
        p_items: items
      });
      if (res.error) throw res.error;
      data = res.data;
      showMessage(`Nota ${data.note_number} guardada. Total oficial ${money.format(Number(data.total_amount))}; comisión oficial ${money.format(Number(data.total_commission))}.${data.requires_new_closure_version ? ' Ese mes ya tenía cierre: genera una versión nueva.' : ''}`, 'success');
    }
    resetNoteForm();
    if (notesSearchActive && lastNoteSearch) await searchNoteByNumber(lastNoteSearch); else await loadNotes();
    loadMonthSummary();
  } catch (error) {
    showMessage(`No se guardó: ${friendlyError(error)}`, 'error');
  } finally { btn.disabled = false; }
});

$('refreshNotesBtn').addEventListener('click', () => { const input = $('noteSearchInput'); if (input) input.value = ''; loadNotes(); });
$('noteSearchForm')?.addEventListener('submit', (e) => { e.preventDefault(); searchNoteByNumber($('noteSearchInput')?.value || ''); });
$('loadMoreNotesBtn')?.addEventListener('click', () => { notesLimit = (notesLimit === null ? notesCache.length : notesLimit) + NOTES_PAGE_SIZE; loadNotes(); });
$('showAllNotesBtn')?.addEventListener('click', () => { notesLimit = null; loadNotes(); });
$('showRecentNotesBtn')?.addEventListener('click', () => { notesLimit = NOTES_PAGE_SIZE; const input = $('noteSearchInput'); if (input) input.value = ''; loadNotes(); });
$('refreshEvidenceBtn')?.addEventListener('click', () => loadEvidences());
$('loadMoreEvidenceBtn')?.addEventListener('click', () => { evidenceLimit = (evidenceLimit === null ? (evidenceTotal || 0) : evidenceLimit) + NOTES_PAGE_SIZE; loadEvidences(); });
$('showAllEvidenceBtn')?.addEventListener('click', () => { evidenceLimit = null; loadEvidences(); });
$('showRecentEvidenceBtn')?.addEventListener('click', () => { evidenceLimit = NOTES_PAGE_SIZE; loadEvidences(); });

$('closureForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  clearMessage();
  if (currentProfile?.role !== 'admin') { showMessage('Solo el administrador puede generar el cierre mensual.', 'error'); return; }
  const value = $('closureMonth').value;
  if (!/^\d{4}-\d{2}$/.test(value)) { showMessage('Elige el mes del cierre.', 'error'); return; }
  const [year, month] = value.split('-').map(Number);
  const btn = e.submitter; btn.disabled = true;
  try {
    const { data, error } = await supabaseClient.rpc('ssm2_generate_monthly_closure', {
      p_year: year,
      p_month: month
    });
    if (error) throw error;
    renderClosure(data);
    showMessage(data.already_existed ? 'Ese cierre ya existía y no cambió.' : `Cierre generado, versión ${data.version_number}.`, 'success');
  } catch (error) {
    showMessage(`No se pudo generar el cierre: ${friendlyError(error)}`, 'error');
  } finally { btn.disabled = false; }
});

$('downloadClosureXlsxBtn').addEventListener('click', downloadClosureXlsx);

$('passwordForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  clearMessage();
  const p1 = $('newPassword').value;
  const p2 = $('newPassword2').value;
  if (p1.length < 8) { showMessage('La nueva contraseña debe tener al menos 8 caracteres.', 'error'); return; }
  if (p1 !== p2) { showMessage('Las contraseñas no coinciden.', 'error'); return; }
  const btn = e.submitter; btn.disabled = true;
  try {
    const { error } = await supabaseClient.auth.updateUser({ password: p1 });
    if (error) throw error;
    e.target.reset();
    showMessage('Contraseña cambiada. Úsala la próxima vez que inicies sesión.', 'success');
  } catch (error) {
    showMessage(`No se pudo cambiar la contraseña: ${friendlyError(error)}`, 'error');
  } finally { btn.disabled = false; }
});

/* Foto de evidencia: cámara o foto guardada en galería/archivos. Sin OCR. */
function handlePhotoSelection(e) {
  const file = e.target.files?.[0] || null;
  selectedPhotoFile = file;
  // Solo una foto queda seleccionada: se limpia el otro botón.
  for (const id of ['photoInput', 'photoGalleryInput']) {
    const input = $(id);
    if (input && input !== e.target) input.value = '';
  }
  if (photoObjectUrl) URL.revokeObjectURL(photoObjectUrl);
  photoObjectUrl = null;
  if (!file) {
    $('photoPreview').removeAttribute('src');
    $('photoPreview').classList.add('hidden');
    $('removePhotoBtn').classList.add('hidden');
    return;
  }
  photoObjectUrl = URL.createObjectURL(file);
  $('photoPreview').src = photoObjectUrl;
  $('photoPreview').classList.remove('hidden');
  $('removePhotoBtn').classList.remove('hidden');
  showMessage('Foto lista como evidencia: al guardar la nota se subirá privada y ligada a esta nota. Captura los datos manualmente; todavía no se lee con OCR.', 'info');
}
$('photoInput').addEventListener('change', handlePhotoSelection);
$('photoGalleryInput').addEventListener('change', handlePhotoSelection);
$('removePhotoBtn').addEventListener('click', () => {
  selectedPhotoFile = null;
  $('photoInput').value = '';
  $('photoGalleryInput').value = '';
  if (photoObjectUrl) URL.revokeObjectURL(photoObjectUrl);
  photoObjectUrl = null;
  $('photoPreview').removeAttribute('src');
  $('photoPreview').classList.add('hidden');
  $('removePhotoBtn').classList.add('hidden');
});

/* ---------------- Arranque ---------------- */
(function start() {
  $('saleDate').value = todayLocalISO();
  $('closureMonth').value = todayLocalISO().slice(0, 7);
  addItem();
  const cfg = loadConfig();
  if (cfg) {
    try {
      initSupabase(cfg);
      supabaseClient.auth.onAuthStateChange(() => {
        // Evita recargar en bucle: solo reacciona si cambia el usuario.
        supabaseClient.auth.getSession().then(({ data }) => {
          const uid = data.session?.user?.id || null;
          if (uid !== (currentUser?.id || null)) refreshSession().catch((e) => showMessage(friendlyError(e), 'error'));
        });
      });
      refreshSession().catch((e) => showMessage(friendlyError(e), 'error'));
    } catch (error) {
      showMessage(friendlyError(error), 'error');
    }
  } else {
    refreshSession().catch(() => {});
  }
})();
