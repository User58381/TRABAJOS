"use strict";

(() => {
  const $ = (selector) => document.querySelector(selector);
  const config = window.PORTAL_CONFIG || {};
  const fragment = new URLSearchParams(location.hash.slice(1));
  const access = fragment.get("docente") || fragment.get("familia");
  const fmtDate = new Intl.DateTimeFormat("es-MX", {
    weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC",
  });
  const localDate = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Matamoros", year: "numeric", month: "2-digit", day: "2-digit",
  });
  const subjects = {
    "Lectura y lenguaje": "Lenguajes",
    "Matemáticas": "Saberes y Pensamiento Científico",
    "Atención y pensamiento": "Saberes y Pensamiento Científico",
    "Emociones y convivencia": "De lo Humano y lo Comunitario",
    "Habilidades para la vida": "De lo Humano y lo Comunitario",
    "Creatividad y motricidad": "De lo Humano y lo Comunitario",
  };
  let role = "", catalog = null, key = null, filter = "all", revision = 0;
  let loading = false, requestSerial = 0, previewSerial = 0, editing = null;
  let bookUrl = null, bookPromise = null, imageUrl = null;
  const jobs = new Set();
  const records = new Map();
  let catalogById = new Map();

  function create(tag, css, text) {
    const el = document.createElement(tag);
    if (css) el.className = css;
    if (text !== undefined) el.textContent = text;
    return el;
  }
  function button(label, css, fn) {
    const el = create("button", css, label);
    el.type = "button";
    el.addEventListener("click", fn);
    return el;
  }
  function safeUrl(value) {
    if (!value) return null;
    try {
      const u = new URL(value);
      return u.protocol === "https:" && !u.username && !u.password ? u.href : null;
    } catch { return null; }
  }
  function endpoint(base, path) {
    return base.replace(/\/+$/, "") + "/" + path.replace(/^\/+/, "");
  }
  function norm(s) {
    return String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  }
  function today() {
    const parts = Object.fromEntries(localDate.formatToParts(new Date()).map(p => [p.type, p.value]));
    return parts.year + "-" + parts.month + "-" + parts.day;
  }
  const showDate = (s) => fmtDate.format(new Date(s + "T12:00:00Z"));
  function notice(message = "", error = false) {
    const el = $("#notice");
    el.textContent = message;
    el.hidden = !message;
    el.classList.toggle("error", error);
  }
  function defaultTask(a) {
    return {
      id: a.id, assigned: false, done: false, date: "", completedDate: "", momento: "M2",
      nombre: a.titulo, materia: subjects[a.seccion] || a.seccion || "Lenguajes",
      numero: String(a.index + 1), origen: a.paginaPDF ? "Libro" : "Tarea",
      pagina: a.paginaCuadernillo != null ? String(a.paginaCuadernillo) : "", version: 0,
    };
  }
  const task = (a) => ({ ...defaultTask(a), ...records.get(a.id) });
  function externalLink(label, url) {
    const link = create("a", "link-button", label);
    link.href = url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    return link;
  }
  async function api(path, options = {}) {
    const response = await fetch(endpoint(config.api, path), {
      ...options, cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer",
      headers: { Authorization: "Bearer " + access, ...options.headers },
    });
    let body;
    try { body = await response.json(); } catch { body = {}; }
    if (!response.ok) {
      const e = new Error(body.error || response.statusText);
      e.status = response.status;
      e.record = body.record;
      throw e;
    }
    return body;
  }
  async function getCatalog() {
    const r = await fetch(endpoint(config.materialBase, "catalogo.json"), {
      cache: "no-cache", credentials: "omit", referrerPolicy: "no-referrer",
    });
    if (!r.ok) throw new Error("catalog");
    const data = await r.json();
    if (!Array.isArray(data.actividades)) throw new Error("catalog");
    const ids = new Set();
    data.actividades = data.actividades.map((a, index) => {
      if (typeof a.id !== "string" || !a.id || ids.has(a.id) || !a.titulo) throw new Error("catalog");
      ids.add(a.id);
      return { ...a, index };
    });
    return data;
  }
  async function importKey(value) {
    const padded = value.replace(/-/g, "+").replace(/_/g, "/");
    const bytes = Uint8Array.from(atob(padded), c => c.charCodeAt(0));
    return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["decrypt"]);
  }
  async function readBytes(path) {
    const r = await fetch(endpoint(config.materialBase, path), { credentials: "omit", referrerPolicy: "no-referrer" });
    if (!r.ok) throw new Error("material");
    return new Uint8Array(await r.arrayBuffer());
  }
  async function readBookParts(paths) {
    const parts = [];
    for (let start = 0; start < paths.length; start += 4) {
      const batch = await Promise.all(paths.slice(start, start + 4).map(readBytes));
      parts.push(...batch);
    }
    const bytes = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
    let offset = 0;
    for (const part of parts) {
      bytes.set(part, offset);
      offset += part.byteLength;
    }
    return bytes;
  }
  async function readFile(path, type) {
    const bookParts = path === "libro.bin" && catalog?.partesLibro;
    const encrypted = Array.isArray(bookParts) && bookParts.length
      ? await readBookParts(bookParts)
      : await readBytes(path);
    if (encrypted.length < 28) throw new Error("material");
    const bytes = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: encrypted.subarray(0, 12) }, key, encrypted.subarray(12),
    );
    return URL.createObjectURL(new Blob([bytes], { type }));
  }
  function closePreview() {
    previewSerial++;
    $("#viewer-body").replaceChildren();
    if (imageUrl) { URL.revokeObjectURL(imageUrl); imageUrl = null; }
  }
  async function preview(a = null, forceBook = false) {
    closePreview();
    const seq = previewSerial, body = $("#viewer-body");
    const isBook = !a || forceBook;
    $("#viewer-title").textContent = isBook ? catalog.titulo : task(a).nombre;
    if (!$("#viewer").open) $("#viewer").showModal();
    body.append(create("p", "surface-msg", isBook ? "Abriendo el cuadernillo completo…" : "Abriendo la página…"));
    try {
      if (!isBook && a.url && !a.paginaPDF) {
        const url = safeUrl(a.url);
        if (!url) throw new Error("material");
        body.replaceChildren(externalLink("Abrir material", url));
        return;
      }
      if (isBook) {
        bookPromise ||= readFile("libro.bin", "application/pdf").catch(e => { bookPromise = null; throw e; });
        bookUrl = await bookPromise;
        if (seq !== previewSerial) return;
        const page = a?.paginaPDF || 1;
        const href = bookUrl + "#page=" + page;
        const actions = create("div", "task-actions");
        actions.append(externalLink("Abrir PDF", href));
        const dl = create("a", "link-button", "Descargar PDF");
        dl.href = bookUrl;
        dl.download = "Aprendo-a-mi-ritmo.pdf";
        actions.append(dl);
        const info = create("p", "surface-msg", catalog.paginasPDF + " páginas · " + catalog.titulo);
        const embed = create("iframe", "pdf-frame");
        embed.title = "Vista previa del cuadernillo";
        embed.src = href;
        body.replaceChildren(actions, info, embed);
        return;
      }
      const pdfPage = Number(a.paginaPDF);
      if (!Number.isInteger(pdfPage) || pdfPage < 1) throw new Error("material");
      const url = await readFile("paginas/" + String(pdfPage).padStart(3, "0") + ".bin", "image/jpeg");
      if (seq !== previewSerial) { URL.revokeObjectURL(url); return; }
      imageUrl = url;
      const img = create("img", "scan");
      img.alt = "Hoja de la actividad «" + a.titulo + "»";
      img.src = url;
      const footer = create("div", "task-actions");
      footer.append(externalLink("Ampliar imagen", url), button("Abrir en el PDF", "link-button", () => preview(a, true)));
      body.replaceChildren(create("p", "surface-msg", pageDetails(a)), img, footer);
    } catch {
      if (seq !== previewSerial) return;
      body.replaceChildren(create("p", "surface-msg", "No se pudo abrir el material. Revisa tu conexión e inténtalo otra vez."));
      body.append(button("Reintentar", "link-button", () => preview(a, forceBook)));
      if (!isBook && a?.paginaPDF) body.append(button("Abrir el PDF completo", "link-button", () => preview(a, true)));
    }
  }
  function pageDetails(a) {
    const parts = [];
    if (a.paginaCuadernillo != null) parts.push("Pág. " + a.paginaCuadernillo + " del cuadernillo");
    if (a.paginaPDF) parts.push("Hoja " + a.paginaPDF + " del PDF");
    return parts.join(" · ");
  }
  function showEditor(a) {
    const r = task(a), form = $("#edit-form");
    editing = { a, original: r };
    $("#editor-title").textContent = a.titulo;
    for (const name of ["nombre", "date", "numero", "momento", "materia", "origen", "pagina"]) {
      form.elements.namedItem(name).value = r[name] || "";
    }
    form.elements.date.required = r.assigned;
    form.elements.completedDate.value = r.done ? (r.completedDate || today()) : "";
    form.elements.completedDate.required = r.done;
    form.elements.completedDate.disabled = !r.done;
    form.elements.completedDate.closest("label").hidden = !r.done;
    delete form.dataset.error;
    const message = $("#editor-message");
    if (message) message.remove();
    $("#editor").showModal();
  }
  function editorMessage(text) {
    let el = $("#editor-message");
    if (!el) {
      el = create("p", "surface-msg");
      el.id = "editor-message";
      el.setAttribute("role", "alert");
      $("#edit-form").prepend(el);
    }
    el.textContent = text;
  }
  async function save(record) {
    if (role !== "teacher" || jobs.has(record.id)) return false;
    jobs.add(record.id);
    revision++;
    render();
    notice("Guardando cambios…");
    try {
      const body = await api("api/task", {
        method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(record),
      });
      if (body.record?.id !== record.id) throw new Error("save");
      records.set(record.id, body.record);
      notice("Cambio guardado.");
      return true;
    } catch (e) {
      let message;
      if (e.status === 409) {
        if (e.record?.id === record.id) records.set(record.id, e.record);
        message = "Este trabajo cambió en otro dispositivo. Revisa sus datos e intenta de nuevo.";
        if (editing) $("#editor").close();
      } else if (e.status === 400 || e.status === 422) {
        message = "Revisa la fecha objetivo y los datos del trabajo antes de guardarlo.";
      } else {
        message = "No se pudo confirmar el cambio. Actualiza la lista y revisa el trabajo.";
      }
      notice(message, true);
      if ($("#editor").open) editorMessage(message);
      return false;
    } finally {
      jobs.delete(record.id);
      revision++;
      render();
    }
  }
  function inputCheck(label, checked, disabled, onChange) {
    const group = create("label");
    const check = create("input");
    check.type = "checkbox";
    check.checked = checked;
    check.disabled = disabled;
    check.addEventListener("change", () => onChange(check.checked));
    group.append(check, document.createTextNode(label));
    return group;
  }
  function tile(a, now) {
    const r = task(a), busy = jobs.has(a.id);
    const card = create("article", "task");
    const info = create("div", "task-info");
    const meta = create("div", "task-meta");
    meta.append(create("span", "", a.seccion || "Actividad"));
    if (r.assigned) {
      const late = !r.done && r.date && r.date < now;
      const badge = create("span", "badge " + (r.done ? "done" : late ? "late" : "pending"),
        r.done ? "Realizado" : late ? "Pendiente · fecha pasada" : "Pendiente");
      meta.append(badge);
    }
    const title = create("h3", "task-title", r.nombre);
    const details = [r.numero ? "Trabajo " + r.numero : "", pageDetails(a)].filter(Boolean).join(" · ");
    info.append(meta, title, create("p", "task-sub", details));
    if (role === "family") {
      const dateText = r.date ? "Fecha objetivo · " + showDate(r.date) : "Fecha objetivo por definir";
      info.append(create("p", "task-date", dateText));
      if (r.done && r.completedDate) {
        const when = r.date ? (r.completedDate <= r.date ? " · A tiempo" : " · Después de la fecha") : "";
        info.append(create("p", "task-date", "Realizado el " + showDate(r.completedDate) + when));
      }
      const fields = [r.materia, r.momento, r.origen];
      if (r.pagina && String(r.pagina) !== String(a.paginaCuadernillo ?? "")) fields.push("Página del preset " + r.pagina);
      info.append(create("p", "task-sub", fields.filter(Boolean).join(" · ")));
    }
    const actions = create("div", "task-actions");
    if (a.paginaPDF || !safeUrl(a.url)) {
      actions.append(button("Ver página", "link-button", () => preview(a)));
    } else {
      actions.append(externalLink("Ver material", safeUrl(a.url)));
    }
    card.append(info);
    if (role === "teacher") {
      const controls = create("div", "task-controls");
      const line = create("label", "task-line");
      const dateLabel = create("span", "", r.assigned || r.date ? "Fecha objetivo" : "Fecha al aplicar");
      const date = create("input", "task-date");
      date.type = "date";
      date.value = r.date || now;
      date.disabled = busy;
      date.required = Boolean(r.assigned);
      date.setAttribute("aria-label", "Fecha objetivo de " + r.nombre);
      line.append(dateLabel, date);
      date.addEventListener("change", () => {
        if (r.assigned && !date.value) {
          date.value = r.date;
          notice("Un trabajo asignado necesita fecha objetivo.", true);
          return;
        }
        if (date.value !== r.date) save({ ...r, date: date.value });
      });
      const checks = create("div", "checks");
      checks.append(
        inputCheck("Aplicar", r.assigned, busy, checked => save({
          ...r, assigned: checked, done: checked && r.done, completedDate: checked ? r.completedDate : "", date: checked ? (r.date || today()) : r.date,
        })),
        inputCheck("Ya lo hizo", r.done, busy || !r.assigned, checked => save({ ...r, done: checked, completedDate: checked ? today() : "" })),
      );
      controls.append(line, checks);
      if (r.done && r.completedDate) {
        controls.append(create("small", "task-sub", "Realizado el " + showDate(r.completedDate)));
      }
      actions.append(button("Editar preset", "link-button", () => showEditor(a)));
      card.append(controls);
    }
    card.append(actions);
    return card;
  }
  function render() {
    if (!catalog || !role) return;
    const s = $("#section").value, q = norm($("#query").value), now = today();
    const base = catalog.actividades.filter(a => role === "teacher" || task(a).assigned);
    const totalDone = base.filter(a => task(a).done).length;
    const pending = base.filter(a => task(a).assigned && !task(a).done).length;
    const buttons = [["all", role === "teacher" ? "En catálogo" : "Asignados", base.length], ["pending", "Pendientes", pending], ["done", "Realizados", totalDone]];
    const summary = $("#summary");
    summary.replaceChildren(...buttons.map(([key, text, n]) => {
      const b = button("", "stat", () => { filter = key; render(); $("#summary").querySelector('[aria-pressed="true"]')?.focus(); });
      b.setAttribute("aria-pressed", String(filter === key));
      b.append(create("strong", "", n), create("span", "", text));
      return b;
    }));
    const items = base.filter(a => {
      const r = task(a);
      if (filter === "done" && !r.done || filter === "pending" && (!r.assigned || r.done)) return false;
      return (!s || a.seccion === s) && (!q || norm([a.titulo, r.nombre, a.seccion, r.materia, r.numero, r.pagina, a.paginaPDF].join(" ")).includes(q));
    });
    if (role === "family") {
      items.sort((a, b) => {
        const x = task(a), y = task(b);
        return Number(x.done) - Number(y.done) || String(x.date || "9999").localeCompare(y.date || "9999") || a.index - b.index;
      });
    }
    $("#result-label").textContent = items.length + (items.length === 1 ? " trabajo" : " trabajos");
    $("#import").hidden = role !== "teacher";
    $("#export").hidden = role !== "teacher";
    $("#export").disabled = !base.some(a => task(a).assigned);
    const tasks = $("#tasks");
    if (!items.length) {
      const empty = create("div", "empty");
      const title = !base.length && role === "family" ? "Todavía no hay trabajos asignados" : filter === "pending" && !q && !s ? "Sin trabajos pendientes" : "Sin trabajos en esta vista";
      const message = !base.length && role === "family" ? "Cuando el maestro elija una actividad, aquí aparecerán su página y su fecha objetivo. Mientras tanto puedes consultar el cuadernillo completo." : "Puedes cambiar los filtros para consultar otras actividades.";
      empty.append(create("h3", "", title), create("p", "", message));
      tasks.replaceChildren(empty);
    } else {
      const frag = document.createDocumentFragment();
      for (const a of items) frag.append(tile(a, now));
      tasks.replaceChildren(frag);
    }
  }
  function exportPresets() {
    if (role !== "teacher") return;
    const presets = catalog.actividades.map(a => ({ a, r: task(a) })).filter(x => x.r.assigned).map(({ a, r }) => {
      const p = { nombre: r.nombre, fecha: r.date, momento: r.momento, materia: r.materia, numero: r.numero, origen: r.origen, pagina: r.pagina };
      if (a.paginaPDF) p.hojaEvidencia = String(a.paginaPDF);
      else if (safeUrl(a.url)) p.urlEvidencia = safeUrl(a.url);
      return p;
    });
    if (!presets.length) return;
    const data = { formato: "aula_digital_qr_presets_v1", presets };
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
    const a = create("a");
    a.href = url;
    a.download = "Presets_cuadernillo_" + today() + ".json";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    notice("Presets descargados para importar en tu grupo individual.");
  }
  async function refresh({ explicit = false, catalogToo = false } = {}) {
    if (!access) {
      const teacherPage = document.documentElement?.dataset.portal === "docente";
      if (teacherPage) $("[data-role-label]").textContent = "Acceso docente";
      notice(teacherPage ? "Abre tu enlace personal de edición para administrar el cuadernillo." :
        "Abre el enlace personal que te compartió el maestro para consultar los trabajos.");
      $("#retry").hidden = true;
      return;
    }
    if (loading || jobs.size || $("#editor").open || $("#importer").open) return;
    const serial = ++requestSerial, startRevision = revision;
    loading = true;
    $("#refresh").disabled = true;
    $("#retry").hidden = true;
    if (!role || explicit) notice("Consultando trabajos…");
    try {
      const [session, nextCatalog] = await Promise.all([
        api("api/portal"), !catalog || catalogToo ? getCatalog() : Promise.resolve(catalog),
      ]);
      if (!["teacher", "family"].includes(session.role) || !Array.isArray(session.records) || !session.bookKey) throw new Error("session");
      const newKey = key || await importKey(session.bookKey);
      if (serial !== requestSerial || jobs.size || revision !== startRevision) return;
      const first = !role, updateSections = nextCatalog !== catalog;
      catalog = nextCatalog;
      catalogById = new Map(catalog.actividades.map(a => [a.id, a]));
      key = newKey;
      role = session.role;
      records.clear();
      for (const r of session.records) if (catalogById.has(r.id)) records.set(r.id, r);
      document.body.dataset.role = role;
      $("[data-role-label]").textContent = role === "teacher" ? "Vista docente" : "Familia de Miguel";
      if (updateSections) {
        const sel = $("#section"), old = sel.value;
        sel.replaceChildren(new Option("Todas las áreas", ""));
        for (const name of [...new Set(catalog.actividades.map(a => a.seccion).filter(Boolean))]) sel.add(new Option(name, name));
        if ([...sel.options].some(o => o.value === old)) sel.value = old;
      }
      $("#workspace").hidden = false;
      render();
      if (first) notice("");
      else if (explicit) notice("Lista actualizada.");
      else if ($("#notice").classList.contains("error")) notice("");
    } catch (e) {
      const unauthorized = e.status === 401 || e.status === 403;
      if (unauthorized) {
        $("#workspace").hidden = true;
        role = "";
        records.clear();
        key = null;
        if (bookUrl) URL.revokeObjectURL(bookUrl);
        bookUrl = bookPromise = null;
        $("#viewer").close();
      }
      notice(unauthorized ? "El enlace personal no es válido. Solicita el enlace completo al maestro." :
        role ? "La lista podría tener cambios. Revisa tu conexión y actualízala." : "No se pudieron cargar los trabajos. Revisa tu conexión y vuelve a intentar.", true);
      $("#retry").hidden = unauthorized;
    } finally {
      loading = false;
      $("#refresh").disabled = false;
    }
  }
  let importPlan = [], importBusy = false, importSerial = 0;
  const importer = $("#importer");
  const importFile = $("#import-file");
  const importConfirm = $("#import-confirm");
  const importStatus = $("#import-status");

  function resetImport() {
    importSerial++;
    importPlan = [];
    importFile.value = "";
    importStatus.textContent = "";
    importConfirm.hidden = true;
    $("#import-rows").replaceChildren();
  }
  function renderImport() {
    const list = $("#import-rows");
    const frag = document.createDocumentFragment();
    for (const r of importPlan) {
      const item = create("li");
      const line = create("label");
      if (!r.error && r.changed && !r.result) {
        const check = create("input");
        check.type = "checkbox";
        check.checked = r.selected;
        check.disabled = importBusy;
        check.addEventListener("change", () => {
          r.selected = check.checked;
          importConfirm.disabled = !importPlan.some(x => x.selected);
        });
        line.append(check);
      }
      const label = "Fila " + r.index + (r.name ? " · " + r.name : "");
      line.append(create("span", "", label));
      item.append(line);
      if (r.error) {
        item.append(create("small", "", r.error));
      } else {
        const details = [r.a.titulo, pageDetails(r.a), "Fecha objetivo " + r.next.date, r.next.momento, r.next.materia,
          r.next.numero ? "Trabajo " + r.next.numero : "", r.next.origen];
        const state = r.next.assigned ? r.next.done ? "Realizado" : "Pendiente" : "Sin aplicar";
        item.append(create("small", "", "Coincide por " + r.why.toLowerCase() + ". " + details.filter(Boolean).join(" · ") + ". Estado: " + state + "."));
        if (r.result || !r.changed) item.append(create("small", "", r.result || "Ya tiene estos datos."));
      }
      frag.append(item);
    }
    list.replaceChildren(frag);
  }
  function openImporter() {
    if (role !== "teacher" || jobs.size) return;
    resetImport();
    importer.showModal();
  }
  async function reviewImport() {
    const serial = ++importSerial;
    importPlan = [];
    importConfirm.hidden = true;
    $("#import-rows").replaceChildren();
    const file = importFile.files[0];
    if (!file) { importStatus.textContent = ""; return; }
    try {
      if (file.size > 5 * 1024 * 1024) throw new Error("El archivo supera 5 MB.");
      importStatus.textContent = "Revisando archivo…";
      const text = await file.text();
      if (serial !== importSerial) return;
      importPlan = window.CuadernoPresets.preview(text, catalog.actividades, task);
      importPlan.forEach(r => { r.selected = !r.error && r.changed; });
      const ready = importPlan.filter(r => r.selected).length;
      const excluded = importPlan.filter(r => r.error).length;
      const same = importPlan.length - ready - excluded;
      renderImport();
      importStatus.textContent = ready + " con cambios · " + same + " sin cambios · " + excluded + " omitidos. Revisa las coincidencias.";
      importConfirm.hidden = !ready;
      importConfirm.disabled = !ready;
    } catch (e) {
      if (serial === importSerial) importStatus.textContent = e instanceof SyntaxError ? "No se pudo leer el JSON. Revisa la sintaxis del archivo." : e.message;
    }
  }
  async function applyImport() {
    if (role !== "teacher" || importBusy) return;
    const selected = importPlan.filter(r => r.selected && !r.error && r.changed && !r.result);
    if (!selected.length) return;
    importBusy = true;
    revision++;
    importFile.disabled = importConfirm.disabled = true;
    const close = importer.querySelector("[data-close]");
    close.disabled = true;
    renderImport();
    let ok = 0, failed = 0;
    try {
      for (const r of selected) {
        importStatus.textContent = "Guardando " + (ok + failed + 1) + " de " + selected.length + "…";
        try {
          const response = await api("api/task", {
            method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(r.next),
          });
          if (response.record?.id !== r.a.id) throw new Error("save");
          records.set(r.a.id, response.record);
          r.result = "Guardado.";
          ok++;
        } catch (e) {
          if (e.status === 409 && e.record?.id === r.a.id) records.set(r.a.id, e.record);
          r.result = e.status === 409 ? "Omitido. Otro dispositivo cambió este trabajo desde la vista previa." :
            "No se pudo confirmar el cambio. Actualiza la lista antes de reintentar.";
          failed++;
        }
      }
    } finally {
      revision++;
      importBusy = false;
      importFile.disabled = close.disabled = false;
      importConfirm.hidden = true;
      for (const r of importPlan) {
        if (!r.selected && !r.error && r.changed) r.result = "Sin seleccionar.";
        r.selected = false;
      }
      render();
      renderImport();
      const summary = ok + " guardados · " + failed + " sin confirmar · " + (importPlan.length - selected.length) + " sin aplicar.";
      importStatus.textContent = summary;
      notice("Importación de presets. " + summary, Boolean(failed));
    }
  }
  $("#import").addEventListener("click", openImporter);
  importFile.addEventListener("change", reviewImport);
  importConfirm.addEventListener("click", applyImport);
  importer.addEventListener("cancel", e => { if (importBusy) e.preventDefault(); });
  importer.addEventListener("close", resetImport);
  document.querySelectorAll("[data-close]").forEach(el => el.addEventListener("click", () => el.closest("dialog").close()));
  $("#viewer").addEventListener("close", closePreview);
  $("#editor").addEventListener("close", () => { editing = null; });
  $("#query").addEventListener("input", render);
  $("#section").addEventListener("change", render);
  $("#open-book").addEventListener("click", () => preview());
  $("#export").addEventListener("click", exportPresets);
  $("#refresh").addEventListener("click", () => refresh({ explicit: true, catalogToo: true }));
  $("#retry").addEventListener("click", () => refresh({ explicit: true, catalogToo: true }));
  $("#edit-form").addEventListener("submit", async e => {
    e.preventDefault();
    if (!editing || jobs.has(editing.a.id)) return;
    const form = e.currentTarget, next = { ...editing.original };
    for (const name of ["nombre", "date", "numero", "momento", "materia", "origen", "pagina"]) next[name] = form.elements.namedItem(name).value.trim();
    next.completedDate = next.done ? form.elements.completedDate.value : "";
    if (!next.nombre || !next.materia || !next.origen) {
      editorMessage("Completa el nombre, la materia y el origen del trabajo."); return;
    }
    if (await save(next)) $("#editor").close();
  });
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") refresh(); });
  window.addEventListener("hashchange", () => location.reload());
  setInterval(() => { if (document.visibilityState === "visible" && !$("#viewer").open && !$("#editor").open && !$("#tasks").contains(document.activeElement)) refresh(); }, 30000);
  refresh();
})();
