'use strict';
// Fabrique le PDF d'une recette, sur l'appareil et sans bibliothèque. Testé par tests/tests.html.
// Polices Helvetica standard : présentes dans tous les lecteurs, elles couvrent le français.

const WIN = '€\0‚ƒ„…†‡ˆ‰Š‹Œ\0Ž\0\0‘’“”•–—˜™š›œ\0žŸ'; // caractères 128 à 159 de WinAnsi
const FONT_WIDTHS = [
  '278 278 355 556 556 889 667 191 333 333 389 584 278 333 278 278 556 556 556 556 556 556 556 556 556 556 278 278 584 584 584 556 1015 667 667 722 722 667 611 778 722 278 500 667 556 833 722 778 667 778 722 667 611 722 667 944 667 667 611 278 278 278 469 556 333 556 556 500 556 556 278 556 556 222 222 500 222 833 556 556 556 556 333 500 278 556 500 722 500 500 500 334 260 334 584',
  '278 333 474 556 556 889 722 238 333 333 389 584 278 333 278 278 556 556 556 556 556 556 556 556 556 556 333 333 584 584 584 611 975 722 722 722 722 667 611 778 722 278 556 722 611 833 722 778 667 778 722 667 611 722 667 944 667 667 611 333 278 333 584 556 333 556 611 556 611 556 333 611 611 278 278 556 278 889 611 611 611 611 389 556 333 611 556 778 556 556 500 389 280 389 584',
].map(s => s.split(' ').map(Number));
const WIDE = { 'œ': 944, 'Œ': 1000, 'æ': 889, 'Æ': 1000, '…': 1000, '—': 1000, '•': 350, '°': 400, '½': 834, '¼': 834, '¾': 834, '\u00a0': 278, '×': 584, 'î': 278, 'ï': 278, 'í': 278, 'ì': 278 };

// Ne garde que ce que la police sait dessiner : « ⅓ » devient « 1/3 », les émojis disparaissent.
function pdfClean(text) {
  return [...String(text).normalize('NFC').replace(/(\d)\s*⅓/g, '$1 1/3').replace(/(\d)\s*⅔/g, '$1 2/3')
    .replace(/⅓/g, '1/3').replace(/⅔/g, '2/3').replace(/[\u2009\u202f]/g, '\u00a0').replace(/[\u2010\u2011]/g, '-').replace(/\t/g, ' ').replace(/\u00ad/g, '')]
    .map(c => {
      if (/[ -~\u00a0-\u00ff]/.test(c) || (c !== '\0' && WIN.includes(c))) return c;
      const base = c.normalize('NFD')[0];
      if (/[ -~]/.test(base)) return base;
      return /\p{L}|\p{N}/u.test(c) ? '?' : '';
    }).join('');
}
function pdfWidth(text, size, bold) {
  let w = 0;
  for (const c of text) {
    const base = c.normalize('NFD').charCodeAt(0);
    w += WIDE[c] || (base >= 32 && base < 127 ? FONT_WIDTHS[bold ? 1 : 0][base - 32] : /[‘’]/.test(c) ? 278 : bold ? 611 : 556);
  }
  return w * size / 1000;
}
// Coupe un texte en lignes ; un mot trop long (une adresse web) est coupé lui aussi.
function pdfWrap(text, size, bold, max) {
  const lines = [];
  for (const para of text.split(/\r\n?|\n/)) {
    let line = '';
    for (let word of pdfClean(para).split(/ +/)) {
      if (line && pdfWidth(`${line} ${word}`, size, bold) > max) { lines.push(line); line = ''; }
      while (pdfWidth(word, size, bold) > max) {
        let n = word.length - 1;
        while (n > 1 && pdfWidth(word.slice(0, n), size, bold) > max) n--;
        lines.push(word.slice(0, n));
        word = word.slice(n);
      }
      line = line ? `${line} ${word}` : word;
    }
    lines.push(line);
  }
  return lines;
}
const pdfString = s => '(' + [...s].map(c => {
  const i = WIN.indexOf(c);
  const code = i >= 0 ? 128 + i : c.charCodeAt(0);
  return /[()\\]/.test(c) ? '\\' + c : String.fromCharCode(code);
}).join('') + ')';
const pdfFileName = title => (title.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+/, '').slice(0, 80).trim() || 'Recette') + '.pdf';

// d : { title, meta, portions, ingredients: [{ heading } ou { qty, rest }], steps, notes, source, photo: { jpeg, width, height } }
function recipePdf(d) {
  const W = 595, H = 842, M = 50, INNER = W - 2 * M, BOTTOM = 60;
  const INK = '0.13 0.12 0.16', SOFT = '0.42 0.40 0.47', VIOLET = '0.43 0.25 0.72';
  const pages = [];
  let page, y;
  const newPage = () => { pages.push(page = { ops: [], links: [] }); y = H - M; };
  const room = h => { if (y - h < BOTTOM) newPage(); };
  const put = (s, x, size, bold, color) => page.ops.push(`BT /F${bold ? 2 : 1} ${size} Tf ${color} rg ${x.toFixed(2)} ${y.toFixed(2)} Td ${pdfString(s)} Tj ET`);
  const block = (text, { x = M, size = 11, bold = false, color = INK, lead = 1.45, width = W - M - x, link } = {}) => {
    for (const line of pdfWrap(text, size, bold, width)) {
      room(size * lead);
      y -= size * lead;
      put(line, x, size, bold, color);
      if (link) page.links.push({ link, box: [x, y - 3, x + pdfWidth(line, size, bold), y + size] });
    }
  };
  const heading = (text, side) => {
    room(80); // jamais un titre seul en bas de page
    y -= 34;
    put(pdfClean(text), M, 15, true, VIOLET);
    if (side) put(side, W - M - pdfWidth(side, 11), 11, false, SOFT);
    y -= 8;
    page.ops.push(`0.85 0.80 0.93 RG 0.8 w ${M} ${y.toFixed(2)} m ${W - M} ${y.toFixed(2)} l S`);
    y -= 4;
  };

  newPage();
  if (d.photo) {
    const h = INNER * d.photo.height / d.photo.width;
    y -= h;
    page.ops.push(`q ${INNER} 0 0 ${h.toFixed(2)} ${M} ${y.toFixed(2)} cm /Im Do Q`);
    y -= 12;
  }
  block(d.title, { size: 25, bold: true, lead: 1.2 });
  y -= 2;
  if (d.meta) block(d.meta, { color: SOFT });

  if (d.ingredients.length) {
    heading('Ingrédients', pdfClean(d.portions));
    const colW = (INNER - 24) / 2, lead = 16;
    // Deux colonnes, lues de gauche à droite ; un sous-titre occupe toute la largeur.
    for (let i = 0; i < d.ingredients.length;) {
      if (d.ingredients[i].heading) {
        room(50);
        y -= 6;
        block(d.ingredients[i++].heading, { bold: true });
        continue;
      }
      const row = [d.ingredients[i++]];
      if (d.ingredients[i] && !d.ingredients[i].heading) row.push(d.ingredients[i++]);
      const cells = row.map(l => {
        const qty = pdfClean(l.qty).trim();
        return { qty, lines: pdfWrap(qty + l.rest, 11, false, colW - 14) };
      });
      const tall = Math.max(...cells.map(c => c.lines.length));
      room(tall * lead + 2);
      const top = y;
      cells.forEach((c, k) => {
        const x = M + k * (colW + 24);
        y = top;
        c.lines.forEach((line, j) => {
          y -= lead;
          if (j) return put(line, x + 12, 11, false, INK);
          put('•', x, 11, true, VIOLET);
          // La quantité en gras, si elle tient sur la première ligne.
          const q = c.qty && line.startsWith(c.qty) ? c.qty : '';
          if (q) put(q, x + 12, 11, true, INK);
          const after = line.slice(q.length);
          if (after) put(after, x + 12 + pdfWidth(q, 11, true), 11, false, INK);
        });
      });
      y = top - tall * lead - 2;
    }
  }
  if (d.steps.length) {
    heading('Étapes');
    d.steps.forEach((s, i) => {
      room(34);
      y -= 5;
      const before = page, at = y;
      block(s, { x: M + 24 });
      const end = [page, y];
      page = before; y = at - 11 * 1.45;
      put(`${i + 1}.`, M, 11, true, VIOLET);
      [page, y] = end;
    });
  }
  if (d.notes) { heading('Notes'); y -= 2; block(d.notes); }
  if (d.source) {
    let link;
    try { if (/^https?:\/\//i.test(d.source)) link = new URL(d.source).href; } catch { /* adresse incomplète : texte simple */ }
    y -= 16;
    block('Source : ' + d.source, { size: 10, color: link ? VIOLET : SOFT, link });
  }

  if (pages.length > 1) {
    pages.forEach((p, i) => {
      page = p; y = 34;
      const label = `${i + 1} / ${pages.length}`;
      put(label, W - M - pdfWidth(label, 9), 9, false, SOFT);
    });
  }
  return pdfFile(d.title, pages, W, H, d.photo);
}

// d : { title, week, days: [{ name, midi: [], soir: [], autre: [] }] }. Une seule page, à afficher sur le frigo.
function menuPdf(d) {
  const W = 595, H = 842, M = 44, INK = '0.13 0.12 0.16', SOFT = '0.42 0.40 0.47', VIOLET = '0.43 0.25 0.72';
  const ops = [], dayW = 118, colW = (W - 2 * M - dayW) / 2;
  const put = (s, x, y, size, bold, color) => ops.push(`BT /F${bold ? 2 : 1} ${size} Tf ${color} rg ${x.toFixed(2)} ${y.toFixed(2)} Td ${pdfString(s)} Tj ET`);
  const line = (y, w) => ops.push(`0.85 0.80 0.93 RG ${w} w ${M} ${y.toFixed(2)} m ${W - M} ${y.toFixed(2)} l S`);
  put(pdfClean(d.title), M, H - 72, 26, true, INK);
  put(pdfClean(d.week), M, H - 94, 13, false, SOFT);
  const x = [M, M + dayW, M + dayW + colW], top = H - 138, rowH = (top - 44) / 7;
  put('Midi', x[1], H - 128, 13, true, VIOLET);
  put('Soir', x[2], H - 128, 13, true, VIOLET);
  // La plus grande taille qui tient partout ; au plus petit, la fin est coupée.
  const fill = size => d.days.map(day => [day.autre, day.midi, day.soir].map((list, c) =>
    list.flatMap(t => pdfWrap(t, c ? size : Math.min(size, 11), false, (c ? colW : dayW) - 14))));
  const fits = size => fill(size).every(cells => cells.every((l, c) => (c ? 18 : 34) + l.length * size * 1.3 <= rowH));
  let size = 15;
  while (size > 7 && !fits(size)) size--;
  fill(size).forEach((cells, i) => {
    const at = top - i * rowH;
    line(at, 0.8);
    pdfWrap(d.days[i].name, 12, true, dayW - 10).slice(0, 2).forEach((t, k) => put(t, x[0], at - 20 - k * 15, 12, true, INK));
    cells.forEach((lines, c) => {
      const from = c ? 6 : 38, max = Math.max(1, Math.floor((rowH - from - 4) / (size * 1.3)));
      if (lines.length > max) lines = [...lines.slice(0, max - 1), '…'];
      lines.forEach((t, k) => put(t, x[c], at - from - size - k * size * 1.3, c ? size : Math.min(size, 11), false, INK));
    });
  });
  line(top - 7 * rowH, 0.8);
  return pdfFile(`${d.title}, ${d.week}`, [{ ops, links: [] }], W, H);
}

// Assemblage : une chaîne dont chaque caractère est un octet.
function pdfFile(title, pages, W, H, photo) {
  const objects = [];
  const add = body => objects.push(body);
  const stream = (dict, data) => `<< ${dict} /Length ${data.length} >>\nstream\n${data}\nendstream`;
  const utf16 = s => '<FEFF' + s.split('').map(c => c.charCodeAt(0).toString(16).padStart(4, '0')).join('') + '>';
  const font = name => `<< /Type /Font /Subtype /Type1 /BaseFont /${name} /Encoding /WinAnsiEncoding >>`;
  const first = photo ? 7 : 6; // numéro de la première page ; chaque page prend deux objets
  add('<< /Type /Catalog /Pages 2 0 R /Lang (fr-FR) /ViewerPreferences << /DisplayDocTitle true >> >>');
  add(`<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${first + 2 * i} 0 R`).join(' ')}] >>`);
  add(font('Helvetica'));
  add(font('Helvetica-Bold'));
  add(`<< /Title ${utf16(title)} >>`);
  if (photo) {
    add(stream(`/Type /XObject /Subtype /Image /Width ${photo.width} /Height ${photo.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode`, photo.jpeg));
  }
  pages.forEach((p, i) => {
    const annots = p.links.map(l => `<< /Type /Annot /Subtype /Link /Border [0 0 0] /Rect [${l.box.map(n => n.toFixed(2)).join(' ')}] /A << /S /URI /URI ${pdfString(l.link)} >> >>`);
    add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Contents ${first + 2 * i + 1} 0 R /Resources << /Font << /F1 3 0 R /F2 4 0 R >>${photo ? ' /XObject << /Im 6 0 R >>' : ''} >>${annots.length ? ` /Annots [${annots.join(' ')}]` : ''} >>`);
    add(stream('', p.ops.join('\n')));
  });
  let out = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n';
  const offsets = objects.map((body, i) => { const at = out.length; out += `${i + 1} 0 obj\n${body}\nendobj\n`; return at; });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('')}`
    + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info 5 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Uint8Array.from(out, c => c.charCodeAt(0));
}
