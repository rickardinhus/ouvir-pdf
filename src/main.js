import * as pdfjsLib from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.js?url';
import { Capacitor } from '@capacitor/core';
import { Filesystem, Directory, Encoding } from '@capacitor/filesystem';
import { TextToSpeech } from '@capacitor-community/text-to-speech';
import { Share } from '@capacitor/share';
import { Clipboard } from '@capacitor/clipboard';
import Anthropic from '@anthropic-ai/sdk';

pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const ls = {
  get(k, d) { try { const v = localStorage.getItem('ouvirpdf.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('ouvirpdf.' + k, JSON.stringify(v)); } catch {} },
};
const native = Capacitor.isNativePlatform();
const ROOT = 'OuvirPDF';
const safe = (s) => String(s).replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 80) || 'arquivo';

/* ---------------- armazenamento ---------------- */
const S = {
  docs: [], folders: ls.get('folders', []), folder: '*', cur: null, paras: [], idx: 0,
  mode: 'text', sumIdx: 0, playing: false,
  rate: +ls.get('rate', 1), voice: ls.get('voice', -1), key: ls.get('key', ''),
};

async function readJSON(path, fallback) {
  try { const r = await Filesystem.readFile({ path, directory: Directory.Data, encoding: Encoding.UTF8 }); return JSON.parse(r.data); }
  catch { return fallback; }
}
async function writeJSON(path, value) {
  try { await Filesystem.writeFile({ path, directory: Directory.Data, encoding: Encoding.UTF8, data: JSON.stringify(value), recursive: true }); } catch {}
}
let libT = null;
function saveLib(now) {
  clearTimeout(libT);
  const run = () => writeJSON('lib.json', { docs: S.docs, folders: S.folders });
  if (now) return run();
  libT = setTimeout(run, 1200);
}
const pdfPath = (d) => `${ROOT}/${d.folder ? safe(d.folder) + '/' : ''}${d.file}`;

function b64(buf) {
  const bytes = new Uint8Array(buf); let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function unb64(str) { const bin = atob(str); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; }

async function savePdf(d, buf) {
  // pasta visível: Documentos/OuvirPDF/<pasta>/arquivo.pdf
  try {
    await Filesystem.writeFile({ path: pdfPath(d), directory: Directory.Documents, data: b64(buf), recursive: true });
    d.where = 'docs';
  } catch {
    await Filesystem.writeFile({ path: 'pdf/' + d.id + '.pdf', directory: Directory.Data, data: b64(buf), recursive: true });
    d.where = 'data';
  }
}
async function readPdf(d) {
  const r = d.where === 'docs'
    ? await Filesystem.readFile({ path: pdfPath(d), directory: Directory.Documents })
    : await Filesystem.readFile({ path: 'pdf/' + d.id + '.pdf', directory: Directory.Data });
  return typeof r.data === 'string' ? unb64(r.data) : new Uint8Array(await r.data.arrayBuffer());
}
async function moveDoc(d, folder) {
  const old = pdfPath(d); const prev = d.folder;
  d.folder = folder;
  if (d.where === 'docs') {
    try { await Filesystem.mkdir({ path: pdfPath(d).replace(/\/[^/]+$/, ''), directory: Directory.Documents, recursive: true }).catch(() => {}); await Filesystem.rename({ from: old, to: pdfPath(d), directory: Directory.Documents, toDirectory: Directory.Documents }); }
    catch { d.folder = prev; $('stat').textContent = 'Não consegui mover o arquivo de pasta.'; }
  }
  saveLib(true); renderLib();
}
async function delDoc(d) {
  S.docs = S.docs.filter((x) => x.id !== d.id); saveLib(true);
  try { if (d.where === 'docs') await Filesystem.deleteFile({ path: pdfPath(d), directory: Directory.Documents }); else await Filesystem.deleteFile({ path: 'pdf/' + d.id + '.pdf', directory: Directory.Data }); } catch {}
  try { await Filesystem.deleteFile({ path: 'txt/' + d.id + '.json', directory: Directory.Data }); } catch {}
  if (S.cur && S.cur.id === d.id) { await stopAll(); S.cur = null; S.paras = []; renderDoc(); renderSum(); }
  renderLib();
}

/* ---------------- PDF -> texto ---------------- */
async function extract(data, onProg) {
  const pdf = await pdfjsLib.getDocument({ data }).promise;
  const out = [];
  for (let p = 1; p <= pdf.numPages; p++) {
    onProg && onProg(p, pdf.numPages);
    const tc = await (await pdf.getPage(p)).getTextContent();
    const lines = []; let line = '', lastY = null;
    for (const it of tc.items) {
      if (!('str' in it)) continue;
      const y = it.transform[5];
      if (lastY !== null && Math.abs(y - lastY) > 3 && line.trim()) { lines.push(line.trim()); line = ''; }
      line += it.str; lastY = y;
      if (it.hasEOL) { lines.push(line.trim()); line = ''; lastY = null; }
    }
    if (line.trim()) lines.push(line.trim());
    const nonEmpty = lines.filter(Boolean);
    const avg = nonEmpty.reduce((a, l) => a + l.length, 0) / Math.max(1, nonEmpty.length);
    let para = ''; const paras = [];
    const flush = () => { const t = para.replace(/\s+/g, ' ').trim(); if (t) paras.push(t); para = ''; };
    for (const l of lines) {
      if (!l) { flush(); continue; }
      if (/^\d{1,4}$/.test(l)) continue;
      if (para.endsWith('-') && /^[a-zà-ú]/.test(l)) para = para.slice(0, -1) + l; else para += (para ? ' ' : '') + l;
      if (/[.:!?;)"”]$/.test(l) && l.length < avg * 0.75) flush();
    }
    flush();
    for (const t of paras) out.push({ p, t });
  }
  const res = [];
  for (const x of out) {
    const last = res[res.length - 1];
    if (last && last.p === x.p && last.t.length < 220 && (last.t + x.t).length < 1200) last.t += ' ' + x.t; else res.push({ ...x });
  }
  const fin = [];
  for (const x of res) {
    if (x.t.length <= 1400) { fin.push(x); continue; }
    const sents = x.t.match(/[^.!?]+[.!?]+["”]?\s*|[^.!?]+$/g) || [x.t]; let c = '';
    for (const s of sents) { if ((c + s).length > 1200 && c) { fin.push({ p: x.p, t: c.trim() }); c = ''; } c += s; }
    if (c.trim()) fin.push({ p: x.p, t: c.trim() });
  }
  return { paras: fin.map((x) => ({ p: x.p, t: x.t.slice(0, 3500) })), pages: pdf.numPages };
}

/* ---------------- envio ---------------- */
$('file').addEventListener('change', async (e) => {
  const files = [...e.target.files]; e.target.value = '';
  for (const f of files) {
    try {
      $('stat').textContent = 'Abrindo ' + f.name + '…';
      const buf = await f.arrayBuffer();
      const { paras, pages } = await extract(new Uint8Array(buf.slice(0)), (p, n) => { $('stat').textContent = `Lendo ${f.name}: página ${p} de ${n}`; });
      if (!paras.length) { $('stat').textContent = f.name + ' parece ser uma imagem escaneada, sem texto selecionável. Use um PDF com texto.'; continue; }
      const d = { id: uid(), title: f.name.replace(/\.pdf$/i, ''), file: safe(f.name.replace(/\.pdf$/i, '')) + '.pdf', folder: S.folder !== '*' ? S.folder : '', pages, n: paras.length, pos: 0, created: Date.now(), summary: null };
      if (S.docs.some((x) => x.folder === d.folder && x.file === d.file)) d.file = safe(d.title) + ' ' + d.id.slice(-4) + '.pdf';
      await savePdf(d, buf);
      await writeJSON('txt/' + d.id + '.json', paras);
      S.docs.unshift(d); await saveLib(true);
      $('stat').textContent = `${f.name}: ${pages} ${pages === 1 ? "página" : "páginas"}, salvo em ${d.where === 'docs' ? 'Documentos/' + pdfPath(d) : 'armazenamento do app'}.`;
      renderLib(); await openDoc(d);
    } catch (err) {
      console.error(err);
      $('stat').textContent = 'Não consegui ler ' + f.name + '. Ele está protegido por senha ou corrompido?';
    }
  }
});

async function getParas(d) {
  const cached = await readJSON('txt/' + d.id + '.json', null);
  if (cached && cached.length) return cached;
  const data = await readPdf(d);
  const x = await extract(data, (p, n) => { $('stat').textContent = `Preparando: página ${p} de ${n}`; });
  await writeJSON('txt/' + d.id + '.json', x.paras); $('stat').textContent = '';
  return x.paras;
}
async function openDoc(d) {
  await stopAll();
  let paras;
  try { paras = await getParas(d); } catch { $('stat').textContent = 'Não encontrei o arquivo deste PDF. Ele foi apagado da pasta? Envie de novo.'; return; }
  S.cur = d; S.paras = paras; S.idx = Math.min(d.pos || 0, paras.length - 1); S.sumIdx = 0;
  ls.set('last', d.id);
  renderLib(); renderDoc(); renderSum();
}

/* ---------------- biblioteca ---------------- */
function folders() { const s = new Set(S.folders); S.docs.forEach((d) => d.folder && s.add(d.folder)); return [...s].sort((a, b) => a.localeCompare(b)); }
function renderLib() {
  const fs = folders();
  $('chips').innerHTML = [['*', 'Todos'], ['', 'Sem pasta'], ...fs.map((f) => [f, f])]
    .map(([v, l]) => `<button data-f="${esc(v)}" aria-pressed="${S.folder === v}">${esc(l)}</button>`).join('') + '<button data-new="1">+ Nova pasta</button>';
  const ds = S.docs.filter((d) => S.folder === '*' || (d.folder || '') === S.folder);
  $('list').innerHTML = ds.length ? ds.map((d) => {
    const pc = d.n ? Math.round(100 * (d.pos || 0) / d.n) : 0;
    return `<div class="item${S.cur && S.cur.id === d.id ? ' cur' : ''}" data-id="${esc(d.id)}">
<button class="t" data-open="1">${esc(d.title)}</button>
<div class="m">${d.pages} ${d.pages === 1 ? "página" : "páginas"} · ${pc}% ouvido${d.summary ? ' · resumo pronto' : ''}</div>
<div class="pb"><i style="width:${pc}%"></i></div>
<div class="a"><select data-mv="1" aria-label="Pasta"><option value="">Sem pasta</option>${fs.map((f) => `<option ${f === (d.folder || '') ? 'selected' : ''}>${esc(f)}</option>`).join('')}</select><button data-play="1">Ouvir</button><button class="del" data-del="1">Excluir</button></div></div>`;
  }).join('') : `<p class="empty">${S.docs.length ? 'Nenhum PDF nesta pasta.' : 'Sua biblioteca está vazia. Toque em “Enviar PDF do celular”.'}</p>`;
}
$('chips').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.new) { $('newF').classList.add('on'); $('newFI').focus(); return; }
  S.folder = b.dataset.f; renderLib();
});
async function addFolder() {
  const v = $('newFI').value.trim(); if (!v) return;
  if (!S.folders.includes(v)) S.folders.push(v);
  try { await Filesystem.mkdir({ path: ROOT + '/' + safe(v), directory: Directory.Documents, recursive: true }); } catch {}
  S.folder = v; $('newFI').value = ''; $('newF').classList.remove('on'); saveLib(true); renderLib();
}
$('newFOk').addEventListener('click', addFolder);
$('newFI').addEventListener('keydown', (e) => { if (e.key === 'Enter') addFolder(); });
$('list').addEventListener('click', async (e) => {
  const it = e.target.closest('.item'); if (!it) return;
  const d = S.docs.find((x) => x.id === it.dataset.id); if (!d) return;
  if (e.target.closest('[data-open]')) { await openDoc(d); $('pText').scrollIntoView({ behavior: 'smooth' }); }
  if (e.target.closest('[data-play]')) { if (!S.cur || S.cur.id !== d.id) await openDoc(d); setMode('text'); start(); window.scrollTo({ top: 0, behavior: 'smooth' }); }
  const del = e.target.closest('[data-del]');
  if (del) {
    if (del.dataset.sure) delDoc(d);
    else { del.dataset.sure = '1'; del.textContent = 'Confirmar exclusão'; setTimeout(() => { if (del.isConnected) { delete del.dataset.sure; del.textContent = 'Excluir'; } }, 4000); }
  }
});
$('list').addEventListener('change', (e) => {
  const s = e.target.closest('[data-mv]'); if (!s) return;
  const d = S.docs.find((x) => x.id === e.target.closest('.item').dataset.id); if (d) moveDoc(d, s.value);
});

/* ---------------- texto e legenda ---------------- */
function renderDoc() {
  const d = S.cur;
  $('docT').textContent = d ? d.title : 'Nenhum PDF aberto';
  if (!d) { $('txt').innerHTML = '<p class="empty">Abra um PDF da biblioteca.</p>'; $('docP').textContent = ''; return; }
  let pg = 0;
  $('txt').innerHTML = S.paras.map((x, i) => { let h = ''; if (x.p !== pg) { pg = x.p; h = `<div class="pg">Página ${pg}</div>`; } return h + `<p data-i="${i}">${esc(x.t)}</p>`; }).join('');
  showPara(S.idx, false);
}
$('txt').addEventListener('click', (e) => { const p = e.target.closest('p[data-i]'); if (!p) return; setMode('text'); S.idx = +p.dataset.i; start(); });

let words = [], starts = [], wOn = -1;
function setCaption(text, label) {
  $('capL').textContent = label;
  words = []; starts = [];
  text.replace(/\S+/g, (m, o) => { words.push(m); starts.push(o); return m; });
  wOn = -1;
  $('capT').innerHTML = words.map((w) => `<w>${esc(w)}</w> `).join('');
  $('capT').scrollTop = 0;
}
function markWord(i) {
  if (i === wOn || !words.length) return;
  i = Math.max(0, Math.min(words.length - 1, i));
  const ws = $('capT').children;
  for (let k = 0; k < ws.length; k++) { ws[k].classList.toggle('on', k <= i); ws[k].classList.toggle('now', k === i); }
  wOn = i;
  const el = ws[i], c = $('capT');
  if (el && (el.offsetTop > c.scrollTop + c.clientHeight - 40 || el.offsetTop < c.scrollTop)) c.scrollTop = el.offsetTop - 20;
}
function markChar(ch) { let k = 0; while (k + 1 < starts.length && starts[k + 1] <= ch) k++; markWord(k); }
function showPara(i, scroll = true) {
  if (!S.paras.length) return;
  S.idx = i; const x = S.paras[i];
  setCaption(x.t, `Transcrição ao vivo · página ${x.p}`);
  $('docP').textContent = `Página ${x.p} de ${S.cur.pages} · trecho ${i + 1}/${S.paras.length}`;
  $('barI').style.width = (100 * i / Math.max(1, S.paras.length - 1)) + '%';
  document.querySelectorAll('#txt p.cur').forEach((p) => p.classList.remove('cur'));
  const p = document.querySelector(`#txt p[data-i="${i}"]`);
  if (p) { p.classList.add('cur'); if (scroll && $('follow').checked && S.mode === 'text') p.scrollIntoView({ block: 'center', behavior: 'smooth' }); }
  if (S.cur && S.cur.pos !== i) { S.cur.pos = i; saveLib(); updateItem(); }
}
function updateItem() {
  const it = document.querySelector(`.item[data-id="${CSS.escape(S.cur.id)}"]`); if (!it) return;
  const pc = Math.round(100 * S.cur.pos / S.cur.n);
  it.querySelector('.pb i').style.width = pc + '%';
  it.querySelector('.m').textContent = `${S.cur.pages} ${S.cur.pages === 1 ? "página" : "páginas"} · ${pc}% ouvido${S.cur.summary ? ' · resumo pronto' : ''}`;
}

/* ---------------- resumo ---------------- */
function sumLines() {
  const s = S.cur && S.cur.summary; if (!s) return [];
  const L = [{ text: 'Resumo de ' + S.cur.title + '. ' + (s.tema || ''), k: 'tema' }];
  (s.pontos || []).forEach((p, i) => L.push({ text: `Ponto ${i + 1}: ${p.titulo}. ${p.texto}`, k: String(i) }));
  if (s.fechamento) L.push({ text: 'Para fechar: ' + s.fechamento, k: 'fim' });
  return L;
}
function renderSum() {
  const s = S.cur && S.cur.summary;
  $('mkSum').hidden = !S.key;
  $('mkSum').textContent = s ? 'Gerar de novo' : 'Gerar resumo automático';
  if (!S.cur) { $('sum').innerHTML = '<p class="empty">Abra um PDF para criar o resumo.</p>'; return; }
  if (!s) {
    $('sum').innerHTML = `<p class="empty">${S.key ? 'Toque em “Gerar resumo automático”.' : 'Toque em “Pedir ao app do Claude”, escolha o Claude na lista e envie. Quando ele responder, copie a resposta e toque em “Colar resposta do Claude”.'}</p>`;
    return;
  }
  $('sum').innerHTML = `<p class="lead">${esc(s.tema || '')}</p>` +
    (s.pontos || []).map((p, i) => `<div class="pt" data-k="${i}"><b class="n">${i + 1}</b><div><h3>${esc(p.titulo)}</h3><p>${esc(p.texto)}</p></div></div>`).join('') +
    (s.fechamento ? `<div class="pt" data-k="fim"><b class="n">✓</b><div><h3>Para fechar</h3><p>${esc(s.fechamento)}</p></div></div>` : '');
}
$('sum').addEventListener('click', (e) => {
  const p = e.target.closest('.pt'); if (!p) return;
  const j = sumLines().findIndex((l) => l.k === p.dataset.k);
  setMode('sum'); S.sumIdx = Math.max(0, j); start();
});

const SUMP = `Você é um tutor universitário. Leia o material abaixo (texto extraído de um PDF de faculdade) e escreva, em português do Brasil, um resumo PARA SER OUVIDO EM ÁUDIO: frases claras, sem markdown, sem símbolos, sem abreviações difíceis de pronunciar.
Use de 5 a 9 pontos, na ordem do texto, priorizando conceitos, definições, argumentos centrais e o que tem mais chance de cair em prova. Não invente nada que não esteja no texto.
Formato da resposta: SOMENTE um JSON assim:
{"tema":"1 a 2 frases dizendo do que o texto trata","pontos":[{"titulo":"título curto","texto":"2 a 4 frases explicando o ponto, com definições e exemplos do próprio texto"}],"fechamento":"1 a 2 frases ligando os pontos e o que lembrar para a prova"}`;
const SCHEMA = {
  type: 'object', additionalProperties: false, required: ['tema', 'pontos', 'fechamento'],
  properties: {
    tema: { type: 'string' }, fechamento: { type: 'string' },
    pontos: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['titulo', 'texto'], properties: { titulo: { type: 'string' }, texto: { type: 'string' } } } },
  },
};
function fullText() { return S.paras.map((x) => x.t).join('\n'); }
function cleanSummary(s) {
  if (!s || !Array.isArray(s.pontos) || !s.pontos.length) throw new Error('formato');
  return { tema: String(s.tema || ''), pontos: s.pontos.slice(0, 12).map((p) => ({ titulo: String(p.titulo || ''), texto: String(p.texto || '') })), fechamento: String(s.fechamento || '') };
}
async function setSummary(s) {
  S.cur.summary = cleanSummary(s); saveLib(true); renderSum(); updateItem();
  // cópia em texto ao lado do PDF
  if (S.cur.where === 'docs') {
    try { await Filesystem.writeFile({ path: pdfPath(S.cur).replace(/\.pdf$/i, '') + ' - resumo.txt', directory: Directory.Documents, encoding: Encoding.UTF8, data: sumLines().map((l) => l.text).join('\n\n'), recursive: true }); } catch {}
  }
  $('sumSt').textContent = 'Resumo pronto. Toque em “Ouvir o resumo” ou em um ponto.';
}

// Resumo automático com a API do Claude (chave do próprio usuário)
$('mkSum').addEventListener('click', async () => {
  if (!S.key || !S.cur) return;
  $('mkSum').disabled = true; $('sumSt').textContent = 'O Claude está lendo o PDF e separando os pontos principais…';
  try {
    const client = new Anthropic({ apiKey: S.key, dangerouslyAllowBrowser: true });
    const msg = await client.beta.messages.stream({
      model: 'claude-opus-5-5',
      max_tokens: 16000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'medium', format: { type: 'json_schema', schema: SCHEMA } },
      messages: [{ role: 'user', content: `${SUMP}\n\nTítulo do arquivo: ${S.cur.title}\n<texto>\n${fullText()}\n</texto>` }],
    }).finalMessage();
    if (msg.stop_reason === 'refusal') throw new Error('O Claude recusou este texto.');
    const text = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
    await setSummary(JSON.parse(text));
  } catch (e) {
    console.error(e);
    const st = e && e.status;
    $('sumSt').textContent = st === 401 ? 'Chave da API inválida. Confira nas configurações.'
      : st === 429 ? 'Muitos pedidos agora. Tente de novo em alguns minutos.'
      : st === 400 && /credit/i.test(e.message || '') ? 'Sua conta da API está sem créditos.'
      : 'Não consegui gerar o resumo: ' + (e.message || 'erro desconhecido');
  } finally { $('mkSum').disabled = false; }
});

// Resumo grátis pelo app do Claude
$('shSum').addEventListener('click', async () => {
  if (!S.cur) { $('sumSt').textContent = 'Abra um PDF primeiro.'; return; }
  const txt = `${SUMP}\n\nTítulo do arquivo: ${S.cur.title}\n<texto>\n${fullText()}\n</texto>`;
  try { await Clipboard.write({ string: txt }); } catch {}
  try {
    if (txt.length > 400000) throw new Error('grande');
    await Share.share({ title: 'Resumo: ' + S.cur.title, text: txt, dialogTitle: 'Escolha o Claude' });
    $('sumSt').textContent = 'Depois que o Claude responder, copie a resposta inteira e toque em “Colar resposta do Claude”.';
  } catch {
    $('sumSt').textContent = 'O pedido foi copiado. Abra o app do Claude, cole numa conversa nova e envie. Depois copie a resposta e toque em “Colar resposta do Claude”.';
  }
});
$('pasteSum').addEventListener('click', async () => {
  $('pasteBox').hidden = false;
  try { const r = await Clipboard.read(); if (r && r.value && /"pontos"/.test(r.value)) $('pasteT').value = r.value; } catch {}
  $('pasteT').focus();
});
$('pasteOk').addEventListener('click', async () => {
  if (!S.cur) return;
  const raw = $('pasteT').value;
  const m = raw.match(/\{[\s\S]*\}/);
  try { await setSummary(JSON.parse(m ? m[0] : raw)); $('pasteBox').hidden = true; $('pasteT').value = ''; }
  catch {
    // aceita também texto comum: cada parágrafo vira um ponto
    const parts = raw.split(/\n\s*\n|\n(?=\d+[.)]\s)/).map((x) => x.trim()).filter(Boolean);
    if (!parts.length) { $('sumSt').textContent = 'Cole a resposta do Claude primeiro.'; return; }
    await setSummary({ tema: '', pontos: parts.map((t, i) => ({ titulo: 'Parte ' + (i + 1), texto: t.replace(/^\d+[.)]\s*/, '') })), fechamento: '' });
    $('pasteBox').hidden = true; $('pasteT').value = '';
  }
});

/* ---------------- modos ---------------- */
function setMode(m) {
  if (S.mode !== m) stopAll();
  S.mode = m;
  $('mText').setAttribute('aria-pressed', m === 'text'); $('mSum').setAttribute('aria-pressed', m === 'sum');
  $('pText').hidden = m !== 'text'; $('pSum').hidden = m !== 'sum';
  if (m === 'text' && S.paras.length) showPara(S.idx, false);
  if (m === 'sum') {
    const L = sumLines();
    if (L.length) setCaption(L[Math.min(S.sumIdx, L.length - 1)].text, 'Resumo em áudio');
    else setCaption(S.cur ? 'Gere o resumo abaixo para ouvir os pontos principais.' : 'Abra um PDF primeiro.', 'Resumo em áudio');
  }
}
$('mText').addEventListener('click', () => setMode('text'));
$('mSum').addEventListener('click', () => setMode('sum'));

/* ---------------- voz ---------------- */
let voices = []; // {i, name, lang, net}
async function loadVoices() {
  if (!native) { $('voice').innerHTML = '<option value="-1">Voz do navegador</option>'; return; }
  try {
    const r = await TextToSpeech.getSupportedVoices();
    voices = (r.voices || []).map((v, i) => ({ i, name: v.name || v.voiceURI || '', lang: (v.lang || '').replace('_', '-'), net: v.localService === false || /network/i.test(v.name || v.voiceURI || '') }))
      .filter((v) => /^pt/i.test(v.lang))
      .sort((a, b) => (b.lang.toLowerCase() === 'pt-br') - (a.lang.toLowerCase() === 'pt-br') || b.net - a.net);
  } catch { voices = []; }
  let n = 0;
  $('voice').innerHTML = '<option value="-1">Padrão do celular</option>' + voices.map((v) =>
    `<option value="${v.i}">${v.lang.toLowerCase() === 'pt-br' ? 'Brasil' : 'Portugal'} ${++n}${v.net ? ' · alta qualidade (online)' : ' · offline'}</option>`).join('');
  if (S.voice === -1 && voices.length) S.voice = voices[0].i; // melhor voz pt-BR encontrada
  if (![...$('voice').options].some((o) => +o.value === S.voice)) S.voice = -1;
  $('voice').value = String(S.voice);
}
$('voice').addEventListener('change', () => { S.voice = +$('voice').value; ls.set('voice', S.voice); if (S.playing) restart(); });
$('testV').addEventListener('click', async () => {
  await stopAll();
  try { await TextToSpeech.speak({ text: 'Olá! Esta é a voz que vai ler os seus textos da faculdade.', lang: 'pt-BR', rate: S.rate, voice: S.voice, queueStrategy: 0 }); } catch {}
});
$('moreV').addEventListener('click', async () => { try { await TextToSpeech.openInstall(); } catch {} });
$('rate').value = String(S.rate);
$('rate').addEventListener('change', () => { S.rate = +$('rate').value; ls.set('rate', S.rate); if (S.playing) restart(); });
$('key').value = S.key;
$('key').addEventListener('change', () => { S.key = $('key').value.trim(); ls.set('key', S.key); renderSum(); });
$('cfgBtn').addEventListener('click', () => $('cfg').showModal());

/* ---------------- reprodução ----------------
   Os próximos trechos ficam na fila do motor de voz do Android,
   então a leitura continua mesmo com a tela bloqueada. */
const AHEAD = 40;
let token = 0, queued = 0, cur = 0;
function items() { return S.mode === 'sum' ? sumLines().map((l) => l.text) : S.paras.map((x) => x.t); }
function setPlayUI() { $('icPlay').hidden = S.playing; $('icPause').hidden = !S.playing; $('play').setAttribute('aria-label', S.playing ? 'Pausar' : 'Tocar'); }
function showItem(i) {
  if (S.mode === 'sum') {
    S.sumIdx = i; const L = sumLines(); if (!L[i]) return;
    setCaption(L[i].text, 'Resumo em áudio');
    document.querySelectorAll('.pt').forEach((p) => p.classList.toggle('cur', p.dataset.k === L[i].k));
  } else showPara(i);
}
function speakOne(k, flush, my) {
  const all = items();
  queued = k + 1;
  const p = TextToSpeech.speak({ text: all[k], lang: 'pt-BR', rate: S.rate, pitch: 1.0, voice: S.voice, queueStrategy: flush ? 0 : 1 });
  p.then(() => {
    if (my !== token) return;
    if (k >= items().length - 1) { S.playing = false; setPlayUI(); $('capL').textContent += ' · fim'; return; }
    cur = k + 1; showItem(cur); fill(my);
  }).catch(() => { if (my === token) { S.playing = false; setPlayUI(); } });
}
function fill(my) { const n = items().length; while (queued < n && queued - cur < AHEAD) speakOne(queued, false, my); }
async function start() {
  const all = items();
  if (!all.length) { if (!S.cur) $('file').click(); return; }
  token++; const my = token;
  cur = S.mode === 'sum' ? Math.min(S.sumIdx, all.length - 1) : S.idx;
  S.playing = true; setPlayUI(); showItem(cur);
  if (!native) { browserPlay(cur, my); return; }
  speakOne(cur, true, my); fill(my);
}
async function stopAll() {
  token++; S.playing = false; setPlayUI();
  if (native) { try { await TextToSpeech.stop(); } catch {} } else { try { speechSynthesis.cancel(); } catch {} }
}
async function restart() { await stopAll(); start(); }
$('play').addEventListener('click', () => (S.playing ? stopAll() : start()));
async function jump(dir) {
  const n = items().length; if (!n) return;
  const i = Math.max(0, Math.min(n - 1, (S.mode === 'sum' ? S.sumIdx : S.idx) + dir));
  const was = S.playing; await stopAll(); showItem(i); if (was) start();
}
$('prev').addEventListener('click', () => jump(-1));
$('next').addEventListener('click', () => jump(1));
$('bar').addEventListener('click', async (e) => {
  if (S.mode !== 'text' || !S.paras.length) return;
  const r = $('bar').getBoundingClientRect();
  const i = Math.round((e.clientX - r.left) / r.width * (S.paras.length - 1));
  const was = S.playing; await stopAll(); showPara(i); if (was) start();
});
// legenda palavra a palavra: o Android avisa qual trecho está falando
if (native) TextToSpeech.addListener('onRangeStart', (info) => { if (S.playing) markChar(info.start); });

// reserva para testar no navegador do computador
function browserPlay(i, my) {
  const all = items(); if (i >= all.length) { S.playing = false; setPlayUI(); return; }
  showItem(i);
  const u = new SpeechSynthesisUtterance(all[i]); u.lang = 'pt-BR'; u.rate = S.rate;
  u.onboundary = (ev) => { if (my === token) markChar(ev.charIndex); };
  u.onend = () => { if (my === token && S.playing) browserPlay(i + 1, my); };
  speechSynthesis.speak(u);
}

/* ---------------- início ---------------- */
(async () => {
  const lib = await readJSON('lib.json', null);
  if (lib) { S.docs = lib.docs || []; S.folders = lib.folders || []; }
  renderLib(); setMode('text'); renderSum();
  await loadVoices();
  const last = S.docs.find((x) => x.id === ls.get('last', '')) || S.docs[0];
  if (last) openDoc(last);
})();
