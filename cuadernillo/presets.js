"use strict";

window.CuadernoPresets = (() => {
  const format = "aula_digital_qr_presets_v1";
  const inherited = ["fecha", "momento", "materia", "numero", "origen", "pagina"];
  const limits = { nombre: 350, materia: 180, numero: 60, origen: 80, pagina: 80, momento: 40, hojaEvidencia: 250, referencia: 350 };
  const moments = new Set(["M1", "M2", "M3", "M4", "M5", "M6", "EXTRA"]);
  const has = (obj, k) => Object.prototype.hasOwnProperty.call(obj, k);

  function norm(s) {
    return String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
      .replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ");
  }
  function text(obj, k) {
    let value = obj[k];
    if (["numero", "pagina", "hojaEvidencia"].includes(k) && Number.isSafeInteger(value) && value >= 0) value = String(value);
    if (typeof value !== "string" || /[\x00-\x1f\x7f]/.test(value) || value.length > (limits[k] || 4096)) {
      throw new Error("Campo inválido: " + k + ".");
    }
    return value.trim();
  }
  function validDate(s) {
    if (!/^[1-9]\d{3}-\d{2}-\d{2}$/.test(s)) return false;
    const d = new Date(s + "T00:00:00Z");
    return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === s;
  }
  function numberPage(s) {
    const match = /^(?:(?:p|pag|pagina|hoja)\s*)?(\d+)$/.exec(norm(s));
    return match ? Number(match[1]) : null;
  }
  function locate(items, row, titulo) {
    const names = new Set([norm(row.nombre), norm(titulo)]);
    const folio = row.pagina ? numberPage(row.pagina) : null;
    const hoja = row.hojaEvidencia ? numberPage(row.hojaEvidencia) : null;
    const titled = items.filter(({ a, original }) => names.has(norm(a.titulo)) || names.has(norm(original.nombre)));
    const fits = ({ a, original }) =>
      (folio === null || folio === numberPage(a.paginaCuadernillo) || folio === numberPage(original.pagina)) &&
      (hoja === null || hoja === Number(a.paginaPDF));
    if (titled.length) {
      const matched = titled.filter(fits);
      if (matched.length === 1) return { ...matched[0], why: "Título" };
      throw new Error(!matched.length ? "El título y las páginas apuntan a trabajos distintos." : "El título coincide con varias actividades.");
    }
    if (folio !== null && hoja !== null && !row.urlEvidencia) {
      const matched = items.filter(({ a }) => a.paginaCuadernillo != null && a.paginaPDF != null &&
        folio === numberPage(a.paginaCuadernillo) && hoja === Number(a.paginaPDF));
      if (matched.length === 1) return { ...matched[0], why: "Página del cuadernillo y hoja del PDF" };
      if (matched.length > 1) throw new Error("Las páginas coinciden con varias actividades.");
    }
    throw new Error("Sin coincidencia segura en el catálogo.");
  }
  function preview(input, activities, getRecord) {
    const obj = JSON.parse(input.trim().replace(/^\uFEFF/, ""));
    if (!obj || obj.formato !== format) throw new Error("El archivo debe tener el formato " + format + ".");
    if (!Array.isArray(obj.presets) || !obj.presets.length || obj.presets.length > 1000) throw new Error("El archivo debe contener de 1 a 1000 presets.");
    const defaults = {};
    for (const k of inherited) if (has(obj, k)) defaults[k] = text(obj, k);
    if (has(defaults, "fecha") && !validDate(defaults.fecha)) throw new Error("La fecha general es inválida. Usa AAAA-MM-DD.");
    if (has(defaults, "momento") && !moments.has(defaults.momento.toUpperCase())) throw new Error("El momento general es inválido.");
    const available = activities.map(a => ({ a, original: getRecord(a) }));
    const rows = obj.presets.map((inputRow, n) => {
      const out = { index: n + 1, name: "" };
      try {
        if (!inputRow || typeof inputRow !== "object" || Array.isArray(inputRow)) throw new Error("Se esperaba un objeto.");
        const row = { ...defaults };
        for (const k of [...inherited, "nombre", "referencia", "hojaEvidencia", "urlEvidencia"]) if (has(inputRow,k)) row[k] = text(inputRow,k);
        if (!row.nombre) throw new Error("Falta el nombre del trabajo.");
        out.name = row.nombre;
        if (!validDate(row.fecha)) throw new Error("Falta una fecha objetivo válida (AAAA-MM-DD).");
        row.momento = (row.momento ?? "M1").toUpperCase();
        if (!moments.has(row.momento)) throw new Error("Momento inválido. Usa M1 a M6 o EXTRA.");
        const fullName = row.referencia && !norm(row.nombre).includes(norm(row.referencia)) ? row.nombre + " · " + row.referencia : row.nombre;
        if (fullName.length > limits.nombre) throw new Error("El título supera 350 caracteres.");
        const { a, original, why } = locate(available, row, fullName);
        const next = { ...original, nombre: fullName, date: row.fecha, momento: row.momento, origen: row.origen ?? "Tarea" };
        for (const k of ["materia","numero","pagina"]) if (has(row,k)) next[k] = row[k];
        const changed = Object.keys(next).some(k => next[k] !== original[k]);
        Object.assign(out, { a, next, why, changed });
      } catch (e) { out.error = e.message; }
      return out;
    });
    const counts = new Map();
    for (const r of rows) if (r.a) counts.set(r.a.id, (counts.get(r.a.id) || 0) + 1);
    for (const r of rows) if (r.a && counts.get(r.a.id) > 1) r.error = "Varias filas del archivo apuntan al mismo trabajo.";
    return rows;
  }
  return { preview };
})();
