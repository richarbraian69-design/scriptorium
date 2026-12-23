'use strict';
/*
 * Scriptorium — servidor dos estudos: banco de estudos, latim e violino.
 * Guarda tudo num arquivo JSON dentro do disco do Railway (sem banco externo),
 * cuida do login e avisa os aparelhos abertos quando algo muda.
 */
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream');
const Anthropic = require('@anthropic-ai/sdk').default;

const PORTA = process.env.PORT || 3000;
function discoEm(p) { try { return fs.statSync(p).isDirectory() && fs.statSync(p).dev !== fs.statSync(__dirname).dev; } catch (e) { return false; } }
const DADOS = path.resolve(process.env.SCRIPTORIUM_DADOS || process.env.RAILWAY_VOLUME_MOUNT_PATH || (discoEm('/data') ? '/data' : path.join(__dirname, 'dados')));
const ARQ = path.join(DADOS, 'scriptorium.json');
const BACKUPS = path.join(DADOS, 'backups');
const ARQUIVOS = path.join(DADOS, 'arquivos');
const FUSO = process.env.FUSO || 'America/Sao_Paulo';
const COLECOES = new Set(['banco', 'sessoes', 'vocab', 'estado', 'arquivos', 'eneida', 'classica']);
const SEG = /^[A-Za-z0-9_\-.~:@+]{1,120}$/;
const DIAS_SESSAO = 90;
const COPIAS = 30;

/* ---------- Armazenamento ---------- */
fs.mkdirSync(BACKUPS, { recursive: true });
fs.mkdirSync(ARQUIVOS, { recursive: true });
let db = { usuarios: [], sessoes: {}, docs: {}, apagados: {}, seq: 0, dicionario: {} };
if (fs.existsSync(ARQ)) {
  try { db = Object.assign(db, JSON.parse(fs.readFileSync(ARQ, 'utf8'))); }
  catch (e) { console.error('Não consegui ler ' + ARQ + '. Corrija ou restaure uma cópia da pasta backups/. Nada foi apagado.', e.message); process.exit(1); }
}
let timerGravar = null, ultimoErroGravar = '', ultimaGravacao = 0;
function gravar() { clearTimeout(timerGravar); timerGravar = setTimeout(gravarAgora, 250); }
function gravarAgora() {
  timerGravar = null;
  if (!db.criadoEm) db.criadoEm = new Date().toISOString();
  try {
    const tmp = ARQ + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, ARQ);
    ultimaGravacao = Date.now(); ultimoErroGravar = '';
  } catch (e) { ultimoErroGravar = e.message; console.error('[dados] NÃO consegui gravar em ' + ARQ + ': ' + e.message); }
}
const NO_RAILWAY = !!(process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_PROJECT_ID || process.env.RAILWAY_SERVICE_ID);
function discoSeparado() { try { return fs.statSync(DADOS).dev !== fs.statSync(__dirname).dev; } catch (e) { return false; } }
function dadosPersistentes() {
  if (!NO_RAILWAY) return true;
  const vol = process.env.RAILWAY_VOLUME_MOUNT_PATH || (DADOS === '/data' ? '/data' : '');
  return !!vol && (DADOS === path.resolve(vol) || DADOS.startsWith(path.resolve(vol) + path.sep)) && discoSeparado();
}
const INICIADO = new Date();
function encerrar() { if (timerGravar) gravarAgora(); process.exit(0); }
process.on('SIGTERM', encerrar);
process.on('SIGINT', encerrar);

function hojeNoFuso() {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: FUSO, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  const g = t => (p.find(x => x.type === t) || {}).value;
  return g('year') + '-' + g('month') + '-' + g('day');
}
function copiaDeSeguranca(nome) {
  if (timerGravar) gravarAgora();
  if (!fs.existsSync(ARQ)) return;
  fs.copyFileSync(ARQ, path.join(BACKUPS, nome));
  const antigos = fs.readdirSync(BACKUPS).filter(f => /^scriptorium-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
  antigos.slice(0, Math.max(0, antigos.length - COPIAS)).forEach(f => { try { fs.unlinkSync(path.join(BACKUPS, f)); } catch (e) {} });
}
function backupDiario() {
  const alvo = 'scriptorium-' + hojeNoFuso() + '.json';
  if (db.usuarios.length && !fs.existsSync(path.join(BACKUPS, alvo))) copiaDeSeguranca(alvo);
}
setInterval(backupDiario, 30 * 60 * 1000);
setTimeout(backupDiario, 5000);

/* ---------- Utilidades ---------- */
class Erro extends Error { constructor(m, status) { super(m); this.status = status || 400; } }
function novoId(prefixo) { return prefixo + crypto.randomBytes(9).toString('base64url'); }
function normNome(n) { return String(n || '').trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, ''); }
function hashSenha(senha) { const sal = crypto.randomBytes(16).toString('hex'); return sal + ':' + crypto.scryptSync(String(senha), sal, 64).toString('hex'); }
function senhaConfere(senha, guardado) {
  const [sal, h] = String(guardado || '').split(':'); if (!sal || !h) return false;
  const x = crypto.scryptSync(String(senha), sal, 64), y = Buffer.from(h, 'hex');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function validarNome(n) { n = String(n || '').trim(); if (n.length < 1 || n.length > 40) throw new Erro('O nome precisa ter entre 1 e 40 letras.'); return n; }
function validarSenha(s) { s = String(s || ''); if (s.length < 6 || s.length > 100) throw new Erro('A senha precisa ter pelo menos 6 caracteres.'); return s; }
function cookies(req) {
  const o = {}; (req.headers.cookie || '').split(';').forEach(c => { const i = c.indexOf('='); if (i > 0) o[c.slice(0, i).trim()] = decodeURIComponent(c.slice(i + 1).trim()); });
  return o;
}
function perfil(u) { return { id: u.id, nome: u.nome, admin: !!u.admin }; }
function caminho(col, id) {
  if (!COLECOES.has(col)) throw new Erro('Coleção desconhecida: ' + col);
  if (!SEG.test(String(id || ''))) throw new Erro('Identificador inválido.');
  return col + '/' + id;
}
function objeto(d) { if (!d || typeof d !== 'object' || Array.isArray(d)) throw new Erro('Os dados precisam ser um objeto.'); return d; }
function mesclar(alvo, novo) {
  for (const k of Object.keys(novo)) {
    const v = novo[k];
    if (v && typeof v === 'object' && !Array.isArray(v) && alvo[k] && typeof alvo[k] === 'object' && !Array.isArray(alvo[k])) mesclar(alvo[k], v);
    else alvo[k] = v;
  }
  return alvo;
}

/* ---------- Sessões ---------- */
function abrirSessao(req, res, u) {
  const t = crypto.randomBytes(32).toString('hex');
  db.sessoes[t] = { uid: u.id, criada: Date.now() }; gravar();
  res.set('Set-Cookie', 'scriptorium_sessao=' + t + '; HttpOnly; Path=/; Max-Age=' + (DIAS_SESSAO * 86400) + '; SameSite=Lax' + (req.secure ? '; Secure' : ''));
}
function usuarioDe(req) {
  const t = cookies(req).scriptorium_sessao, s = t && db.sessoes[t];
  if (!s) return null;
  if (Date.now() - s.criada > DIAS_SESSAO * 864e5) { delete db.sessoes[t]; gravar(); return null; }
  return db.usuarios.find(u => u.id === s.uid) || null;
}
const tentativas = new Map();
function limitarLogin(req) {
  const ip = req.ip || 'x', t = tentativas.get(ip);
  if (t && t.ate > Date.now() && t.n >= 8) throw new Erro('Muitas tentativas. Espere 15 minutos e tente de novo.', 429);
}
function falhouLogin(req) {
  const ip = req.ip || 'x', t = tentativas.get(ip);
  if (!t || t.ate < Date.now()) tentativas.set(ip, { n: 1, ate: Date.now() + 15 * 60 * 1000 }); else t.n++;
}

/* ---------- Avisos ao vivo (cada aparelho aberto recebe o número da última mudança) ---------- */
const ouvintes = new Set();
function avisar() { const msg = 'data: ' + db.seq + '\n\n'; for (const r of ouvintes) { try { r.write(msg); } catch (e) {} } }
setInterval(() => { for (const r of ouvintes) { try { r.write(': ping\n\n'); } catch (e) {} } }, 25000);
function escrever(p, dados, uid) {
  db.seq++;
  if (dados === null) { delete db.docs[p]; db.apagados[p] = db.seq; }
  else { db.docs[p] = { d: dados, s: db.seq, em: new Date().toISOString(), por: uid }; delete db.apagados[p]; }
  gravar(); avisar();
  return db.seq;
}

/* ---------- Ponto de partida: latim no capítulo VI e os exercícios de violino ---------- */
function semear(uid) {
  if (Object.keys(db.docs).length) return;
  const tudo = { l1: true, l2: true, l3: true, gram: true, pa: true, pb: true, pc: true }, feitos = {};
  for (let c = 1; c <= 5; c++) feitos[c] = Object.assign({}, tudo);
  const ex = (id, nome) => ({ id, nome, foco: '', bpmMeta: null, ativo: true });
  escrever('estado/latim', { atual: 6, feitos }, uid);
  escrever('estado/violino', { exercicios: [ex('afinacao', 'Afinação em melodia'), ex('vibrato', 'Vibrato'), ex('cordas', 'Mudança de cordas'), ex('maoesq', 'Posição da mão esquerda')] }, uid);
  escrever('estado/geral', { metaLatim: 5, metaViolino: 5 }, uid);
}

/* ---------- Aplicação ---------- */
const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use((req, res, next) => { res.set('X-Content-Type-Options', 'nosniff'); res.set('Referrer-Policy', 'same-origin'); res.set('X-Frame-Options', 'DENY'); next(); });

const RESET = '<style>:root{color-scheme:light dark;box-sizing:border-box;padding-top:env(safe-area-inset-top,0px);padding-bottom:env(safe-area-inset-bottom,0px)}body{margin:0;padding:0;font:14px -apple-system,BlinkMacSystemFont,sans-serif}img{max-width:100%}[hidden]{display:none!important}</style>';
const CABECA = '<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">' + RESET + '<script>window.SCRIPTORIUM_SERVIDOR=1</script>' +
  '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">' +
  '<meta name="theme-color" content="#F2F2F7" media="(prefers-color-scheme: light)"><meta name="theme-color" content="#000000" media="(prefers-color-scheme: dark)"><meta name="color-scheme" content="light dark">' +
  '<meta name="apple-mobile-web-app-capable" content="yes"><meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="Scriptorium">' +
  '<link rel="manifest" href="/manifest.webmanifest?v=2"><link rel="icon" type="image/png" sizes="32x32" href="/icones/icone-32.png?v=2"><link rel="icon" type="image/png" sizes="64x64" href="/icones/icone-64.png?v=2"><link rel="apple-touch-icon" href="/icones/apple-touch-icon.png?v=2">' +
  '<meta name="robots" content="noindex"></head><body>';
function pagina() { return CABECA + fs.readFileSync(path.join(__dirname, 'publico', 'index.html'), 'utf8') + '</body></html>'; }
const PAGINA = pagina();
app.get('/', (req, res) => { res.set('Cache-Control', 'no-cache'); res.type('html').send(PAGINA); });
app.get('/manifest.webmanifest', (req, res) => res.type('application/manifest+json').send(JSON.stringify({
  name: 'Scriptorium', short_name: 'Scriptorium', start_url: '/', display: 'standalone', background_color: '#F2F2F7', theme_color: '#F2F2F7', lang: 'pt-BR',
  icons: [{ src: '/icones/icone-192.png?v=2', sizes: '192x192', type: 'image/png', purpose: 'any' }, { src: '/icones/icone-512.png?v=2', sizes: '512x512', type: 'image/png', purpose: 'any' }, { src: '/icones/icone-192-maskable.png?v=2', sizes: '192x192', type: 'image/png', purpose: 'maskable' }, { src: '/icones/icone-512-maskable.png?v=2', sizes: '512x512', type: 'image/png', purpose: 'maskable' }]
})));
app.use(express.static(path.join(__dirname, 'publico'), { index: false, maxAge: '7d' }));
app.get('/saude', (req, res) => res.type('text').send('ok'));
app.get('/diagnostico', (req, res) => {
  let arq = 'ainda não existe';
  try { const st = fs.statSync(ARQ); arq = (st.size / 1024).toFixed(1) + ' KB, gravado em ' + st.mtime.toISOString(); } catch (e) {}
  let teste = 'ok';
  try { const t = path.join(DADOS, '.teste-escrita'); fs.writeFileSync(t, String(Date.now())); fs.unlinkSync(t); } catch (e) { teste = 'FALHOU: ' + e.message; }
  let backups = [];
  try { backups = fs.readdirSync(BACKUPS).filter(f => f.endsWith('.json')).sort(); } catch (e) {}
  const ok = dadosPersistentes() && teste === 'ok' && !ultimoErroGravar;
  res.set('Cache-Control', 'no-store').type('text').send([
    'Scriptorium · diagnóstico dos dados', '',
    ok ? 'RESULTADO: OK. Os dados ficam no disco e sobrevivem às atualizações.' : 'RESULTADO: PROBLEMA. Veja as linhas abaixo.', '',
    'Pasta dos dados ........ ' + DADOS,
    'Volume do Railway ...... ' + (process.env.RAILWAY_VOLUME_MOUNT_PATH || (NO_RAILWAY ? 'NENHUM ligado a este serviço' : 'não está no Railway')),
    'Disco separado do app .. ' + (discoSeparado() ? 'sim' : 'NÃO'),
    'Teste de escrita ....... ' + teste,
    'Última gravação ........ ' + (ultimoErroGravar ? 'ERRO: ' + ultimoErroGravar : ultimaGravacao ? new Date(ultimaGravacao).toISOString() : 'nenhuma desde que o servidor ligou'),
    'Arquivo scriptorium.json ' + arq,
    'Dados criados em ....... ' + (db.criadoEm || '—'),
    'Contas ................. ' + db.usuarios.length,
    'Registros guardados .... ' + Object.keys(db.docs).length,
    'Arquivos de estudo ..... ' + (() => { const e = espacoArquivos(); return e.qtd + ' (' + (e.usado / 1048576).toFixed(1) + ' MB)' + (e.total ? ', ' + (e.livre / 1048576).toFixed(0) + ' MB livres de ' + (e.total / 1048576).toFixed(0) + ' MB' : ''); })(),
    'Dicionário ............. ' + (claude ? 'ligado (' + MODELO_DIC + '), ' + Object.keys(db.dicionario || {}).length + ' palavras guardadas, ' + Object.keys(db.correcoes || {}).length + ' correções, ' + Object.keys(db.eneida || {}).length + ' versos da Eneida' : 'desligado: falta ANTHROPIC_API_KEY'),
    'Canto da Eneida ........ ' + (() => { try { return fs.readdirSync(CANTO_DIR).filter(f => f.endsWith('.wav')).length + ' versos cantados guardados'; } catch (e) { return 'nenhum verso cantado ainda'; } })() + (cantoErro ? ' (ERRO: ' + cantoErro + ')' : ''),
    'Cópias de segurança .... ' + (backups.length ? backups.length + ' (última: ' + backups[backups.length - 1] + ')' : 'nenhuma ainda'),
    'Servidor ligado em ..... ' + INICIADO.toISOString()
  ].join('\n'));
});

/* Toda chamada que altera algo precisa do cabeçalho X-Scriptorium (bloqueia formulários de outros sites). */
app.use('/api', (req, res, next) => { res.set('Cache-Control', 'no-store'); if (req.method !== 'GET' && req.get('X-Scriptorium') !== '1') return res.status(403).json({ erro: 'Requisição recusada.' }); next(); });
function exigir(req, res, next) { const u = usuarioDe(req); if (!u) return res.status(401).json({ erro: 'Sua sessão terminou. Entre de novo.' }); req.u = u; next(); }
function exigirAdmin(req, res, next) { if (!req.u.admin) return res.status(403).json({ erro: 'Só o administrador pode fazer isso.' }); next(); }
const rota = fn => (req, res) => Promise.resolve().then(() => fn(req, res)).catch(e => { if (!(e instanceof Erro)) console.error(e); res.status(e.status || 500).json({ erro: e instanceof Erro ? e.message : 'Erro no servidor.' }); });

/* Arquivos de estudo: ficam em /data/arquivos, e a ficha de cada um em docs (coleção arquivos).
 * Só abrem na tela os formatos que o navegador mostra sem risco; o resto é baixado. */
const TIPO_NA_TELA = /^(application\/pdf|image\/(png|jpeg|gif|webp)|audio\/[\w.+-]+|video\/[\w.+-]+)$/;
const MAX_ARQUIVO = 2 * 1024 * 1024 * 1024;
function espacoArquivos() {
  let usado = 0, qtd = 0;
  for (const p in db.docs) if (p.startsWith('arquivos/')) { usado += Number(db.docs[p].d.tam) || 0; qtd++; }
  let total = 0, livre = 0;
  try { const st = fs.statfsSync(DADOS); total = st.blocks * st.bsize; livre = st.bavail * st.bsize; } catch (e) {}
  return { usado, qtd, total, livre };
}
function apagarArquivoDoDisco(id) { try { fs.unlinkSync(path.join(ARQUIVOS, id)); } catch (e) {} }
app.get('/api/arquivos/espaco', exigir, (req, res) => res.json(espacoArquivos()));
app.post('/api/arquivos', exigir, (req, res) => {
  const tam = parseInt(req.get('Content-Length'), 10);
  if (!(tam > 0)) return res.status(411).json({ erro: 'Arquivo vazio.' });
  if (tam > MAX_ARQUIVO) return res.status(413).json({ erro: 'Esse arquivo passa de 2 GB.' });
  const esp = espacoArquivos();
  if (esp.total && tam + 10485760 > esp.livre) return res.status(507).json({ erro: 'Não há espaço no disco para esse arquivo.' });
  let nome = 'arquivo', meta = {};
  try { nome = decodeURIComponent(req.get('X-Nome') || 'arquivo'); } catch (e) {}
  try { meta = JSON.parse(decodeURIComponent(req.get('X-Meta') || '%7B%7D')) || {}; } catch (e) {}
  nome = nome.replace(/[\u0000-\u001f\\/]/g, ' ').trim().slice(0, 200) || 'arquivo';
  const id = novoId('a'), tmp = path.join(ARQUIVOS, id + '.parte'), saida = fs.createWriteStream(tmp);
  pipeline(req, saida, err => {
    if (err || saida.bytesWritten !== tam) {
      fs.unlink(tmp, () => {});
      const semEspaco = err && err.code === 'ENOSPC';
      if (!res.headersSent) res.status(semEspaco ? 507 : 400).json({ erro: semEspaco ? 'Não há espaço no disco para esse arquivo.' : 'O envio foi interrompido. Tente de novo.' });
      return;
    }
    fs.renameSync(tmp, path.join(ARQUIVOS, id));
    const doc = { nome, tipo: String(req.get('Content-Type') || '').split(';')[0].trim().slice(0, 100), tam, criado: hojeNoFuso(), area: String(meta.area || '').slice(0, 60), item: String(meta.item || '').slice(0, 120), notas: '' };
    escrever(caminho('arquivos', id), doc, req.u.id);
    res.json({ id, doc });
  });
});
app.get('/api/arquivos/:id', exigir, (req, res) => {
  if (!SEG.test(req.params.id)) return res.status(404).type('text').send('Arquivo não encontrado.');
  const reg = db.docs['arquivos/' + req.params.id], arq = path.join(ARQUIVOS, req.params.id);
  if (!reg || !fs.existsSync(arq)) return res.status(404).type('text').send('Arquivo não encontrado.');
  const tipo = String(reg.d.tipo || ''), leitura = tipo === 'text/html' && !!reg.d.origem, texto = !leitura && (/^text\//.test(tipo) || /\.(txt|md)$/i.test(reg.d.nome || '')), naTela = !req.query.baixar && (TIPO_NA_TELA.test(tipo) || texto || leitura);
  /* As cópias de leitura são HTML limpo feito pelo próprio servidor; mesmo assim, nada de scripts. */
  if (leitura) res.set('Content-Security-Policy', "sandbox allow-same-origin; default-src 'none'; style-src 'unsafe-inline'");
  res.set({ 'Cache-Control': 'private, max-age=86400', 'X-Frame-Options': 'SAMEORIGIN', 'Content-Disposition': (naTela ? 'inline' : 'attachment') + "; filename*=UTF-8''" + encodeURIComponent(reg.d.nome || 'arquivo') });
  res.set('Content-Type', !naTela ? 'application/octet-stream' : texto ? 'text/plain; charset=utf-8' : leitura ? 'text/html; charset=utf-8' : tipo);
  if (leitura && naTela) {
    try { return res.send(restilizar(fs.readFileSync(arq, 'utf8'))); } catch (e) { return res.status(500).end(); }
  }
  res.sendFile(req.params.id, { root: ARQUIVOS, cacheControl: false }, err => { if (err && !res.headersSent) res.status(err.status || 500).end(); });
});
app.delete('/api/arquivos/:id', exigir, rota((req, res) => {
  const p = caminho('arquivos', req.params.id);
  apagarArquivoDoDisco(req.params.id);
  res.json({ seq: db.docs[p] ? escrever(p, null, req.u.id) : db.seq });
}));

app.use('/api', express.json({ limit: '8mb' }));

/* Conta */
app.get('/api/estado', (req, res) => {
  const u = usuarioDe(req);
  res.json({ primeiroAcesso: db.usuarios.length === 0, logado: !!u, usuario: u ? perfil(u) : null, semDisco: !dadosPersistentes() });
});
app.post('/api/primeiro-acesso', rota((req, res) => {
  if (db.usuarios.length) throw new Erro('O administrador já foi criado. Entre com seu nome e senha.', 403);
  const u = { id: novoId('u'), nome: validarNome(req.body.nome), senha: hashSenha(validarSenha(req.body.senha)), admin: true, criado: new Date().toISOString() };
  db.usuarios.push(u); semear(u.id); abrirSessao(req, res, u); gravar();
  res.json({ usuario: perfil(u) });
}));
app.post('/api/entrar', rota((req, res) => {
  limitarLogin(req);
  const u = db.usuarios.find(x => normNome(x.nome) === normNome(req.body.nome));
  if (!u || !senhaConfere(req.body.senha, u.senha)) { falhouLogin(req); throw new Erro('Nome ou senha incorretos.', 401); }
  tentativas.delete(req.ip || 'x');
  abrirSessao(req, res, u);
  res.json({ usuario: perfil(u) });
}));
app.post('/api/sair', (req, res) => {
  const t = cookies(req).scriptorium_sessao; if (t && db.sessoes[t]) { delete db.sessoes[t]; gravar(); }
  res.set('Set-Cookie', 'scriptorium_sessao=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax');
  res.json({ ok: true });
});
app.post('/api/senha', exigir, rota((req, res) => {
  if (!senhaConfere(req.body.atual, req.u.senha)) throw new Erro('A senha atual não confere.', 403);
  req.u.senha = hashSenha(validarSenha(req.body.nova));
  const atual = cookies(req).scriptorium_sessao;
  for (const t in db.sessoes) if (db.sessoes[t].uid === req.u.id && t !== atual) delete db.sessoes[t];
  gravar(); res.json({ ok: true });
}));
/* Dicionário: o Claude explica a palavra; o que já foi consultado fica guardado e não gasta de novo. */
const MODELO_DIC = process.env.ANTHROPIC_MODELO || 'claude-opus-5-5';
const claude = process.env.ANTHROPIC_API_KEY ? new Anthropic({ timeout: 30000, maxRetries: 1 }) : null;
const FORMATO_DIC = { type: 'object', additionalProperties: false, required: ['encontrado', 'tipo', 'idioma', 'traducao', 'termo', 'significado', 'analise', 'exemplo', 'concreto', 'artigo_pt', 'artigo_en'], properties: {
  concreto: { type: 'boolean' }, artigo_pt: { type: 'string' }, artigo_en: { type: 'string' },
  encontrado: { type: 'boolean' }, tipo: { type: 'string', enum: ['palavra', 'frase'] }, idioma: { type: 'string' }, traducao: { type: 'string' }, termo: { type: 'string' }, significado: { type: 'string' }, analise: { type: 'string' }, exemplo: { type: 'string' } } };
const PEDIDO_DIC = 'Você é o dicionário e tradutor de um estudante brasileiro que aprende latim pelo Familia Romana, de Hans Ørberg, e também estuda outros assuntos. Ele digita ou seleciona uma palavra, uma expressão ou uma frase inteira, às vezes sem mácrons, com palavras divididas por hífen no fim da linha ou com erro de leitura do PDF. Responda em português do Brasil, de forma curta.\n' +
  'Campos comuns: encontrado (false se o texto não for reconhecível; nesse caso deixe os outros campos de texto vazios). tipo ("palavra" para uma palavra ou expressão curta de dicionário; "frase" para uma oração ou trecho). idioma (o idioma do texto, em português, como "Latim").\n' +
  'Se tipo for "palavra": termo (forma de dicionário; em latim, com enunciado, gênero e mácrons, como "via, viae f." ou "amō, amāre, amāvī, amātum"). significado (os sentidos principais, em poucas palavras). analise (em latim, o que é a forma digitada, como "ablativo singular"; vazio se ela já for a forma de dicionário ou não for latim). exemplo (uma frase latina curta com tradução, se for latim; senão, vazio). traducao vazio. Se a palavra for do português, o estudante quer ampliar o vocabulário vernáculo: termo traz a palavra com a classe gramatical (como "vernáculo, adj. e s.m."); significado é uma definição clara e precisa, como num bom dicionário, com os sentidos principais; exemplo é uma frase em português que mostre o uso.\n' +
  'Se tipo for "frase": traducao (a tradução completa e natural para o português; se o texto já estiver em português, traduza para o latim). analise (se for latim, até três observações curtas sobre as construções ou palavras mais difíceis; senão, vazio). termo, significado e exemplo vazios.\n' +
  'Imagem: concreto é true só se a palavra (em qualquer idioma) nomear algo que se vê e se reconhece numa foto ou desenho: um objeto, uma coisa, um animal, uma planta, um alimento, uma parte do corpo, uma construção ou um lugar físico. Para ideias, ações, qualidades, sentimentos, palavras gramaticais e frases, concreto é false. Quando concreto for true, artigo_pt é o título exato do artigo da Wikipédia em português sobre essa coisa no sentido em questão (como "Ampulheta" ou "Ornitorrinco"), e artigo_en o título exato do artigo da Wikipédia em inglês (como "Hourglass"); senão, os dois vazios.\n' +
  'Se não tiver certeza de um sentido, diga isso em vez de inventar.';
function chaveDic(t) { return normNome(t).replace(/\s+/g, ' '); }
const usoDic = { hora: 0, n: 0 };
function contarUso() {
  const hora = Math.floor(Date.now() / 3600000);
  if (usoDic.hora !== hora) { usoDic.hora = hora; usoDic.n = 0; }
  if (++usoDic.n > 200) throw new Erro('Muitas consultas nesta hora. Espere um pouco.', 429);
}
async function comClaude(fn) {
  try { return await fn(); }
  catch (e) {
    if (e instanceof Erro) throw e;
    console.error('[claude] ' + (e.status || '') + ' ' + (e.request_id || '') + ' ' + e.message);
    if (e.status === 401 || e.status === 403) throw new Erro('A chave ANTHROPIC_API_KEY do Railway foi recusada.', 502);
    if (e.status === 429) throw new Erro('Muitas consultas seguidas. Tente de novo em instantes.', 429);
    if (e.status === 404) throw new Erro('O modelo ' + MODELO_DIC + ' não está disponível nessa chave.', 502);
    if (e.status === 400 && /credit|billing/i.test(e.message || '')) throw new Erro('A conta da API da Anthropic está sem crédito.', 502);
    throw new Erro('Não consegui falar com o Claude agora. Tente de novo.', 502);
  }
}
async function chamarClaude(sistema, conteudo, formato, esforco, maxTokens) {
  const r = await claude.beta.messages.create({ model: MODELO_DIC, max_tokens: maxTokens, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
    system: sistema, output_config: { effort: esforco, format: { type: 'json_schema', schema: formato } }, messages: [{ role: 'user', content: conteudo }] });
  if (r.stop_reason === 'refusal') throw new Erro('O Claude não respondeu sobre esse termo.', 422);
  if (r.stop_reason === 'max_tokens') throw new Erro('A resposta ficou longa demais. Tente um trecho menor.', 422);
  const bloco = r.content.find(b => b.type === 'text');
  try { return JSON.parse(bloco.text); } catch (e) { throw new Erro('O Claude respondeu num formato inesperado. Tente de novo.', 502); }
}
function consultarClaude(termo) { return chamarClaude(PEDIDO_DIC, termo, FORMATO_DIC, 'low', 2000); }
/* Imagem de coisas concretas: a foto principal do artigo da Wikipédia (Wikimedia Commons). */
const UA_WIKI = 'Scriptorium/1.0 (app pessoal de estudos; https://scriptorium-production-2a91.up.railway.app)';
async function imagemWiki(lingua, titulo) {
  if (!titulo) return null;
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 8000);
  try {
    const r = await fetch('https://' + lingua + '.wikipedia.org/api/rest_v1/page/summary/' + encodeURIComponent(titulo.replace(/ /g, '_')) + '?redirect=true', { headers: { 'User-Agent': UA_WIKI, Accept: 'application/json' }, signal: ctl.signal });
    if (!r.ok) return null;
    const j = await r.json(), th = j.thumbnail || j.originalimage;
    if (!th || !th.source || j.type === 'disambiguation') return null;
    const u = new URL(th.source);
    if (u.protocol !== 'https:' || !/(^|\.)wikimedia\.org$/.test(u.hostname)) return null;
    u.search = '';
    return { url: u.toString(), pagina: ((j.content_urls || {}).desktop || {}).page || 'https://' + lingua + '.wikipedia.org/wiki/' + encodeURIComponent(titulo), titulo: j.title || titulo };
  } catch (e) { return null; } finally { clearTimeout(t); }
}
async function comImagem(d) {
  if (!d || !d.encontrado || d.tipo !== 'palavra' || !d.concreto) return d;
  d.imagem = (await imagemWiki('pt', d.artigo_pt)) || (await imagemWiki('en', d.artigo_en)) || null;
  return d;
}

app.post('/api/significado', exigir, rota(async (req, res) => {
  const termo = String((req.body || {}).termo || '').replace(/[\u0000-\u001f]/g, ' ').trim();
  if (!termo) throw new Erro('Digite uma palavra.');
  if (termo.length > 800) throw new Erro('Esse trecho é longo demais. Consulte até 800 letras por vez.');
  db.dicionario = db.dicionario || {};
  const k = chaveDic(termo);
  if (db.dicionario[k] && 'concreto' in db.dicionario[k]) return res.json(Object.assign({ guardado: true }, db.dicionario[k]));
  if (!claude) throw new Erro('O dicionário ainda não foi ligado: falta a chave ANTHROPIC_API_KEY no Railway.', 503);
  contarUso();
  const d = await comImagem(await comClaude(() => consultarClaude(termo)));
  if (d.encontrado) { db.dicionario[k] = d; gravar(); }
  res.json(d);
}));

/* Correção de exercícios: o Claude confere a resposta e aponta cada erro. */
const FORMATO_CORRECAO = { type: 'object', additionalProperties: false, required: ['correto', 'resumo', 'erros', 'resposta_corrigida'], properties: {
  correto: { type: 'boolean' }, resumo: { type: 'string' }, resposta_corrigida: { type: 'string' },
  erros: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['trecho', 'correcao', 'explicacao'], properties: { trecho: { type: 'string' }, correcao: { type: 'string' }, explicacao: { type: 'string' } } } } } };
const PEDIDO_CORRECAO = 'Você corrige exercícios de um estudante brasileiro. Na maior parte das vezes são os Pensa do Familia Romana, de Hans Ørberg (completar terminações, completar palavras, responder perguntas em latim ou traduzir), mas podem ser exercícios de outros assuntos. Você recebe a resposta do aluno e, quando houver, o enunciado e o capítulo em que ele está. O texto pode vir sem mácrons ou com erros de leitura do PDF no enunciado.\n' +
  'Corrija com cuidado e responda em português do Brasil. Não conte como erro a falta de mácrons, a ordem livre das palavras do latim nem uma resposta diferente que também esteja correta. Sem enunciado, avalie se a frase está correta na língua em que foi escrita.\n' +
  'Campos: correto (true só se não houver nenhum erro). resumo (uma frase curta: diga que está certo, ou quantos erros há e de que tipo). erros (um item por erro: trecho é exatamente o que o aluno escreveu de errado; correcao é a forma certa; explicacao diz por que, em uma ou duas frases, citando a regra, como caso, concordância ou conjugação; lista vazia se estiver certo). resposta_corrigida (a resposta inteira já corrigida; vazio se estiver certa).';
function limpar(t, max) { return String(t || '').replace(/[\u0000-\u0008\u000b-\u001f]/g, ' ').trim().slice(0, max); }
app.post('/api/corrigir', exigir, rota(async (req, res) => {
  const b = req.body || {}, resposta = limpar(b.resposta, 3000), enunciado = limpar(b.enunciado, 3000), contexto = limpar(b.contexto, 200);
  if (!resposta) throw new Erro('Escreva a sua resposta.');
  db.correcoes = db.correcoes || {};
  const k = chaveDic(contexto + '|' + enunciado + '|' + resposta);
  if (db.correcoes[k]) return res.json(Object.assign({ guardado: true }, db.correcoes[k]));
  if (!claude) throw new Erro('A correção ainda não foi ligada: falta a chave ANTHROPIC_API_KEY no Railway.', 503);
  contarUso();
  const texto = (contexto ? 'Contexto: ' + contexto + '\n\n' : '') + (enunciado ? 'Enunciado:\n' + enunciado + '\n\n' : 'Sem enunciado.\n\n') + 'Resposta do aluno:\n' + resposta;
  const d = await comClaude(() => chamarClaude(PEDIDO_CORRECAO, texto, FORMATO_CORRECAO, 'medium', 6000));
  db.correcoes[k] = d; gravar();
  res.json(d);
}));

/* ---------- Eneida: o Claude analisa cada verso uma única vez e a análise fica guardada ----------
 * Texto latino: edição de J. B. Greenough (1900), pela Perseus Digital Library, em publico/eneida. */
const CLASSES_ENE = ['substantivo', 'adjetivo', 'pronome', 'verbo', 'participio', 'adverbio', 'preposicao', 'conjuncao', 'interjeicao', 'numeral'];
const CASOS_ENE = ['nominativo', 'genitivo', 'dativo', 'acusativo', 'ablativo', 'vocativo', 'locativo', 'nenhum'];
const FORMATO_ENEIDA = { type: 'object', additionalProperties: false, required: ['traducao', 'texto_macrons', 'palavras', 'silabas'], properties: {
  traducao: { type: 'string' }, texto_macrons: { type: 'string' },
  palavras: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['forma', 'lema', 'classe', 'caso', 'detalhe', 'sentido'], properties: {
    forma: { type: 'string' }, lema: { type: 'string' }, classe: { type: 'string', enum: CLASSES_ENE }, caso: { type: 'string', enum: CASOS_ENE }, detalhe: { type: 'string' }, sentido: { type: 'string' } } } },
  silabas: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['texto', 'longa', 'fim_do_pe'], properties: { texto: { type: 'string' }, longa: { type: 'boolean' }, fim_do_pe: { type: 'boolean' } } } } } };
const PEDIDO_ENEIDA = 'Você ajuda um estudante brasileiro a ler a Eneida de Virgílio em latim, verso a verso. Você recebe o livro, o número do verso, o verso, os versos vizinhos (só como contexto) e a lista numerada das palavras do verso. Responda em português do Brasil. Suas respostas servem de gabarito para o aluno conferir a própria análise, então seja exato.\n' +
  'traducao: tradução fiel e natural só deste verso, levando em conta a frase em que ele está; se o sentido depender de palavras dos versos vizinhos, complete entre colchetes.\n' +
  'palavras: exatamente um item para cada palavra da lista, na mesma ordem. forma: a palavra como está no verso. lema: a forma de dicionário com mácrons (substantivos com genitivo e gênero, como "arma, -ōrum n."; verbos com os tempos primitivos, como "canō, -ere, cecinī, cantum"). classe: a classe da palavra neste verso. Use "participio" para particípios e gerundivos, e "verbo" para formas finitas, infinitivos, gerúndios e supinos. Nomes próprios são "substantivo". Demonstrativos, relativos, interrogativos, possessivos, pessoais, reflexivos e indefinidos são "pronome", mesmo quando acompanham um substantivo. caso: o caso da forma neste verso, para substantivos, adjetivos, pronomes, numerais declinados, particípios, gerundivos, gerúndios e supinos; "nenhum" para as demais. detalhe: a análise completa e curta, como "acusativo plural neutro" ou "3ª pessoa do singular do perfeito do indicativo ativo"; diga com que palavra concorda ou qual é a função quando isso ajudar; se houver enclítica (-que, -ne, -ve), classifique a palavra principal e avise aqui. sentido: o significado da palavra neste verso, em poucas palavras.\n' +
  'texto_macrons: o verso exatamente como está, com a mesma pontuação, mas com mácron em toda vogal longa por natureza (como "Arma virumque canō, Trōiae quī prīmus ab ōrīs"). Serve para uma voz ler o verso com a pronúncia reconstituída.\n' +
  'silabas: a escansão do hexâmetro datílico. Um item por sílaba métrica, na ordem. texto: a sílaba como está escrita, sem pontuação, com mácron nas vogais longas por natureza; numa elisão, junte a sílaba elidida à seguinte num único item e ponha a parte elidida entre parênteses, como "(um)il". longa: true para sílaba longa. fim_do_pe: true na última sílaba de cada pé. O verso tem seis pés: os cinco primeiros são dátilos (longa, breve, breve) ou espondeus (longa, longa) e o sexto tem duas sílabas, a primeira longa. Se o verso for incompleto ou você não tiver certeza da escansão, devolva a lista vazia.';
const ROMANOS_ENE = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X', 'XI', 'XII'];
const livrosEneida = {};
function livroEneida(n) {
  if (!livrosEneida[n]) livrosEneida[n] = JSON.parse(fs.readFileSync(path.join(__dirname, 'publico', 'eneida', 'liber-' + n + '.json'), 'utf8')).versos;
  return livrosEneida[n];
}
function palavrasDoVerso(t) { return t.split(/\s+/).map(x => x.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, '')).filter(Boolean); }
function escansaoValida(sil) {
  if (!Array.isArray(sil) || sil.length < 12 || sil.length > 17) return false;
  const pes = []; let pe = [];
  sil.forEach((s, i) => { pe.push(!!s.longa); if (s.fim_do_pe || i === sil.length - 1) { pes.push(pe); pe = []; } });
  if (pes.length !== 6) return false;
  for (let i = 0; i < 5; i++) { const p = pes[i].map(x => (x ? 'L' : 'B')).join(''); if (p !== 'LBB' && p !== 'LL') return false; }
  return pes[5].length === 2 && pes[5][0];
}
async function analisarVerso(livro, idx) {
  const vs = livroEneida(livro), rot = vs[idx][0], texto = vs[idx][1], palavras = palavrasDoVerso(texto);
  const antes = vs.slice(Math.max(0, idx - 3), idx).map(v => v[1]).join('\n'), depois = vs.slice(idx + 1, idx + 4).map(v => v[1]).join('\n');
  const conteudo = 'Eneida, livro ' + ROMANOS_ENE[livro - 1] + ', verso ' + rot + '.\n\n' + (antes ? 'Versos anteriores (contexto):\n' + antes + '\n\n' : '') + 'Verso a analisar:\n' + texto + '\n\n' +
    (depois ? 'Versos seguintes (contexto):\n' + depois + '\n\n' : '') + 'Palavras do verso (' + palavras.length + '):\n' + palavras.map((p, i) => (i + 1) + '. ' + p).join('\n');
  const d = await chamarClaude(PEDIDO_ENEIDA, conteudo, FORMATO_ENEIDA, 'medium', 8000);
  if (!Array.isArray(d.palavras) || d.palavras.length !== palavras.length) throw new Erro('A análise veio incompleta. Tente de novo.', 502);
  d.palavras.forEach((p, i) => { p.forma = palavras[i]; });
  if (!escansaoValida(d.silabas)) d.silabas = [];
  return d;
}
const emCursoEneida = new Map();
function analiseDoVerso(livro, idx) {
  const k = livro + ':' + livroEneida(livro)[idx][0];
  db.eneida = db.eneida || {};
  if (db.eneida[k] && db.eneida[k].texto_macrons) return Promise.resolve(db.eneida[k]);
  if (emCursoEneida.has(k)) return emCursoEneida.get(k);
  const p = comClaude(() => analisarVerso(livro, idx)).then(d => { db.eneida[k] = d; gravar(); emCursoEneida.delete(k); return d; }, e => { emCursoEneida.delete(k); throw e; });
  emCursoEneida.set(k, p);
  return p;
}
app.post('/api/eneida/analise', exigir, rota(async (req, res) => {
  const livro = parseInt((req.body || {}).livro, 10), rot = String((req.body || {}).verso || '');
  if (!(livro >= 1 && livro <= 12)) throw new Erro('Livro de 1 a 12.');
  const idx = livroEneida(livro).findIndex(v => v[0] === rot);
  if (idx < 0) throw new Erro('Verso não encontrado.', 404);
  const k = livro + ':' + rot, guardado = !!((db.eneida || {})[k] || {}).texto_macrons;
  if (!guardado) {
    if (!claude) throw new Erro('A análise ainda não foi ligada: falta a chave ANTHROPIC_API_KEY no Railway.', 503);
    if (!emCursoEneida.has(k)) contarUso();
  }
  res.json(Object.assign({ guardado }, await analiseDoVerso(livro, idx)));
}));
/* Canto: a voz sintética canta o verso a partir da escansão; o áudio fica guardado no disco. */
const CANTO_DIR = path.join(DADOS, 'canto');
let cantoMod = null, cantoErro = '';
function modCanto() {
  if (cantoMod || cantoErro) return cantoMod;
  try { cantoMod = require('./canto'); } catch (e) { cantoErro = e.message; console.error('[canto] não carregou: ' + e.message); }
  return cantoMod;
}
app.get('/api/eneida/canto/:livro/:verso', exigir, rota(async (req, res) => {
  const livro = parseInt(req.params.livro, 10), rot = String(req.params.verso || '');
  if (!(livro >= 1 && livro <= 12)) throw new Erro('Livro de 1 a 12.');
  const idx = livroEneida(livro).findIndex(x => x[0] === rot);
  if (idx < 0) throw new Erro('Verso não encontrado.', 404);
  const k = livro + ':' + rot;
  if (!((db.eneida || {})[k] || {}).texto_macrons) {
    if (!claude) throw new Erro('A análise ainda não foi ligada: falta a chave ANTHROPIC_API_KEY no Railway.', 503);
    if (!emCursoEneida.has(k)) contarUso();
  }
  const d = await analiseDoVerso(livro, idx);
  if (!d.silabas || !d.silabas.length) throw new Erro('Este verso não tem escansão para cantar.', 422);
  const c = modCanto();
  if (!c) throw new Erro('O canto não está disponível neste servidor.', 503);
  const arq = path.join(CANTO_DIR, 'v' + c.VERSAO + '-' + livro + '-' + rot + '.wav');
  if (!fs.existsSync(arq)) { fs.mkdirSync(CANTO_DIR, { recursive: true }); fs.writeFileSync(arq + '.tmp', c.cantar(d.silabas)); fs.renameSync(arq + '.tmp', arq); }
  res.set({ 'Content-Type': 'audio/wav', 'Cache-Control': 'private, max-age=86400', 'X-Tempos': c.tempos(d.silabas).join(',') });
  res.send(fs.readFileSync(arq));
}));

/* Educação clássica: perguntas-guia, conferência da síntese, conceitos, objeções, crítica e fontes de citações. */
const CONTEXTO_CLS = 'O estudante é um católico brasileiro que estuda a educação clássica (artes liberais, Trivium e Quadrivium) porque planeja abrir uma escola. Ele ainda não está convencido de que todo ser humano deve ser educado por essa via, e quer testar essa convicção. Responda em português do Brasil, com precisão. Não invente números de página, citações literais nem detalhes de que não tenha certeza; quando não souber, diga.';
const FORMATOS_CLS = {
  perguntas: { s: { type: 'object', additionalProperties: false, required: ['perguntas'], properties: { perguntas: { type: 'array', items: { type: 'string' } } } },
    p: o => 'Escreva de 5 a 7 perguntas-guia para ler com atenção esta obra, pensando na questão das artes liberais e da educação: ' + o.titulo + '. As perguntas devem apontar para as teses centrais e para o que a obra diz sobre quem deve ser educado e para quê.' },
  conceitos: { s: { type: 'object', additionalProperties: false, required: ['conceitos'], properties: { conceitos: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['termo', 'definicao'], properties: { termo: { type: 'string' }, definicao: { type: 'string' } } } } } },
    p: o => 'Liste de 4 a 6 conceitos-chave desta obra para virar flashcards: ' + o.titulo + '. termo é o conceito (com o termo original entre parênteses quando for latim ou grego); definicao é uma definição curta, como o autor o entende.' },
  sintese: { s: { type: 'object', additionalProperties: false, required: ['bom', 'faltou', 'cuidado'], properties: { bom: { type: 'string' }, faltou: { type: 'array', items: { type: 'string' } }, cuidado: { type: 'array', items: { type: 'string' } } } },
    p: o => 'O estudante leu ' + o.titulo + ' e escreveu a síntese abaixo. Diga em bom o que ele captou bem (uma ou duas frases); em faltou, as ideias centrais da obra que ficaram de fora (no máximo quatro, só as importantes); em cuidado, afirmações que não correspondem ao que o autor diz (vazio se não houver).\n\nSíntese:\n' + o.texto },
  objecao: { s: { type: 'object', additionalProperties: false, required: ['objecao'], properties: { objecao: { type: 'string' } } },
    p: o => 'O estudante monta uma quaestio disputata: "Se todo homem deve ser educado pelas artes liberais". Leia o estado atual (JSON abaixo) e escreva a objeção mais forte contra a educação liberal para todos que ainda não esteja na lista, no estilo de uma objeção escolástica, em duas a quatro frases, citando o autor ou a corrente de onde ela vem.\n\n' + o.texto },
  critica: { s: { type: 'object', additionalProperties: false, required: ['pontos_fortes', 'fragilidades', 'sugestao'], properties: { pontos_fortes: { type: 'array', items: { type: 'string' } }, fragilidades: { type: 'array', items: { type: 'string' } }, sugestao: { type: 'string' } } },
    p: o => 'O estudante montou uma quaestio disputata: "Se todo homem deve ser educado pelas artes liberais". Avalie o Respondeo e as respostas às objeções (JSON abaixo) como um bom professor de filosofia: pontos fortes (até três), fragilidades (até quatro: objeções não respondidas, saltos lógicos, distinções que faltam) e uma sugestão concreta do próximo passo, de leitura ou de argumento.\n\n' + o.texto },
  fonte: { s: { type: 'object', additionalProperties: false, required: ['referencia', 'explicacao', 'confianca'], properties: { referencia: { type: 'string' }, explicacao: { type: 'string' }, confianca: { type: 'string', enum: ['alta', 'média', 'baixa'] } } },
    p: o => 'De onde vem esta citação? Dê a referência mais exata que puder (obra, livro, capítulo, questão, artigo ou parágrafo) e explique em poucas frases, inclusive se o texto mistura fontes ou é atribuído de forma errada. Se não souber, diga com confiança baixa.\n\nCitação: ' + o.texto + (o.titulo ? '\nAtribuída a: ' + o.titulo : '') }
};
app.post('/api/classica/claude', exigir, rota(async (req, res) => {
  const b = req.body || {}, f = FORMATOS_CLS[b.modo];
  if (!f) throw new Erro('Pedido desconhecido.');
  const o = { titulo: limpar(b.titulo, 300), texto: limpar(b.texto, 8000) };
  db.classicaCache = db.classicaCache || {};
  const fixo = (b.modo === 'perguntas' || b.modo === 'conceitos') && SEG.test(String(b.obra || '')), k = fixo ? b.modo + ':' + b.obra : null;
  if (k && !b.novo && db.classicaCache[k]) return res.json(db.classicaCache[k]);
  if (!claude) throw new Erro('O Claude ainda não foi ligado: falta a chave ANTHROPIC_API_KEY no Railway.', 503);
  contarUso();
  const d = await comClaude(() => chamarClaude(CONTEXTO_CLS, f.p(o), f.s, 'medium', 6000));
  if (k) { db.classicaCache[k] = d; gravar(); }
  res.json(d);
}));
/* ---------- Biblioteca da educação clássica: baixa os textos de cada obra ---------- */
const { baixarFonte, permitido: fontePermitida, restilizar } = require('./fontes');
const FONTES = { fila: [], atual: null, erros: {}, feitos: 0 };
const ID_FONTE = /^[\w-]{1,60}$/;
function fonteGuardada(u) { for (const p in db.docs) if (p.startsWith('arquivos/') && db.docs[p] && db.docs[p].d && db.docs[p].d.origem === u) return true; return false; }
function estadoFontes() {
  return { fila: FONTES.fila.length + (FONTES.atual ? 1 : 0), atual: FONTES.atual ? { obra: FONTES.atual.obra, k: FONTES.atual.k } : null, feitos: FONTES.feitos,
    erros: Object.values(FONTES.erros).map(e => ({ obra: e.obra, k: e.k, msg: e.msg })) };
}
async function trabalharFontes() {
  if (FONTES.atual) return;
  while (FONTES.fila.length) {
    const it = FONTES.atual = FONTES.fila.shift();
    try {
      if (!fonteGuardada(it.u)) {
        const r = await baixarFonte(it.u, it.t, it.l), esp = espacoArquivos();
        if (esp.total && r.buf.length + 10485760 > esp.livre) throw new Error('Não há espaço no disco.');
        const id = novoId('a');
        fs.writeFileSync(path.join(ARQUIVOS, id), r.buf);
        escrever(caminho('arquivos', id), { nome: it.t, tipo: r.tipo, tam: r.buf.length, criado: hojeNoFuso(), area: it.area, item: '', notas: '', obra: it.obra, fonte: it.k, origem: it.u, lingua: it.l }, it.uid);
        FONTES.feitos++;
      }
      delete FONTES.erros[it.u];
    } catch (e) {
      FONTES.erros[it.u] = { obra: it.obra, k: it.k, msg: String(e && e.message || e).slice(0, 200), quando: Date.now() };
      console.error('[fontes] ' + it.obra + '/' + it.k + ': ' + (e && e.message));
    }
    await new Promise(r => setTimeout(r, 400));
  }
  FONTES.atual = null;
}
app.get('/api/classica/fontes', exigir, (req, res) => res.json(estadoFontes()));
app.post('/api/classica/fontes', exigir, rota((req, res) => {
  const b = req.body || {}, itens = Array.isArray(b.itens) ? b.itens.slice(0, 300) : [], area = limpar(b.area, 60);
  const naFila = new Set(FONTES.fila.map(x => x.u).concat(FONTES.atual ? [FONTES.atual.u] : []));
  for (const x of itens) {
    const u = String(x && x.u || '').slice(0, 600);
    if (!fontePermitida(u) || !ID_FONTE.test(String(x.obra || '')) || !ID_FONTE.test(String(x.k || ''))) continue;
    const err = FONTES.erros[u];
    if (naFila.has(u) || fonteGuardada(u) || (err && !b.forcar && Date.now() - err.quando < 6 * 3600e3)) continue;
    if (b.forcar) delete FONTES.erros[u];
    FONTES.fila.push({ u, obra: x.obra, k: x.k, t: limpar(x.t, 200) || 'Texto', l: limpar(x.l, 5), area, uid: req.u.id });
    naFila.add(u);
  }
  trabalharFontes();
  res.json(estadoFontes());
}));


app.get('/api/contas', exigir, (req, res) => res.json({ contas: db.usuarios.map(perfil) }));
app.post('/api/contas', exigir, exigirAdmin, rota((req, res) => {
  const nome = validarNome(req.body.nome);
  if (db.usuarios.some(u => normNome(u.nome) === normNome(nome))) throw new Erro('Já existe uma conta com esse nome.');
  db.usuarios.push({ id: novoId('u'), nome, senha: hashSenha(validarSenha(req.body.senha)), admin: !!req.body.admin, criado: new Date().toISOString() });
  gravar(); res.json({ contas: db.usuarios.map(perfil) });
}));
app.post('/api/contas/:id/senha', exigir, exigirAdmin, rota((req, res) => {
  const u = db.usuarios.find(x => x.id === req.params.id); if (!u) throw new Erro('Conta não encontrada.', 404);
  u.senha = hashSenha(validarSenha(req.body.senha));
  for (const t in db.sessoes) if (db.sessoes[t].uid === u.id) delete db.sessoes[t];
  gravar(); res.json({ ok: true });
}));
app.delete('/api/contas/:id', exigir, exigirAdmin, rota((req, res) => {
  if (req.params.id === req.u.id) throw new Erro('Você não pode apagar a sua própria conta.');
  db.usuarios = db.usuarios.filter(u => u.id !== req.params.id);
  for (const t in db.sessoes) if (db.sessoes[t].uid === req.params.id) delete db.sessoes[t];
  gravar(); res.json({ contas: db.usuarios.map(perfil) });
}));

/* Dados */
app.get('/api/dados', exigir, (req, res) => {
  const desde = Math.max(0, parseInt(req.query.desde, 10) || 0);
  const docs = {}, apagados = [];
  for (const p in db.docs) if (!desde || db.docs[p].s > desde) docs[p] = db.docs[p].d;
  if (desde) for (const p in db.apagados) if (db.apagados[p] > desde) apagados.push(p);
  res.json({ seq: db.seq, completo: !desde, docs, apagados });
});
app.get('/api/eventos', exigir, (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  res.write('retry: 4000\n\ndata: ' + db.seq + '\n\n');
  ouvintes.add(res);
  req.on('close', () => ouvintes.delete(res));
});
app.put('/api/doc/:col/:id', exigir, rota((req, res) => {
  const p = caminho(req.params.col, req.params.id);
  res.json({ seq: escrever(p, objeto(req.body.data), req.u.id) });
}));
app.patch('/api/doc/:col/:id', exigir, rota((req, res) => {
  const p = caminho(req.params.col, req.params.id);
  if (!db.docs[p]) throw new Erro('Esse registro não existe mais.', 404);
  const novo = mesclar(JSON.parse(JSON.stringify(db.docs[p].d)), objeto(req.body.data));
  res.json({ seq: escrever(p, novo, req.u.id) });
}));
app.delete('/api/doc/:col/:id', exigir, rota((req, res) => {
  const p = caminho(req.params.col, req.params.id);
  if (req.params.col === 'arquivos') apagarArquivoDoDisco(req.params.id);
  res.json({ seq: db.docs[p] ? escrever(p, null, req.u.id) : db.seq });
}));

/* Cópia dos dados */
app.get('/api/exportar', exigir, (req, res) => {
  const docs = {}; for (const p in db.docs) docs[p] = db.docs[p].d;
  res.set('Content-Disposition', 'attachment; filename="scriptorium-dados-' + hojeNoFuso() + '.json"');
  res.type('application/json').send(JSON.stringify({ formato: 'scriptorium-exportacao', versao: 1, exportadoEm: new Date().toISOString(), docs }, null, 1));
});
app.post('/api/importar', exigir, exigirAdmin, rota((req, res) => {
  const b = req.body || {};
  if (b.formato !== 'scriptorium-exportacao' || !b.docs || typeof b.docs !== 'object') throw new Erro('Esse arquivo não é uma cópia do Scriptorium.');
  if (Object.keys(db.docs).length && !b.substituir) throw new Erro('Já existem dados aqui. Confirme que quer substituir tudo.', 409);
  const novos = {};
  for (const p of Object.keys(b.docs)) { const [c, i, extra] = p.split('/'); if (extra !== undefined) throw new Erro('Registro inválido: ' + p); novos[caminho(c, i)] = objeto(b.docs[p]); }
  if (Object.keys(db.docs).length) copiaDeSeguranca('antes-da-importacao-' + Date.now() + '.json');
  db.seq++;
  for (const p in db.docs) if (!novos[p]) db.apagados[p] = db.seq;
  db.docs = {};
  const em = new Date().toISOString();
  for (const p in novos) db.docs[p] = { d: novos[p], s: db.seq, em, por: req.u.id };
  gravar(); avisar();
  res.json({ ok: true, registros: Object.keys(novos).length });
}));

/* ---------- Porta do JARVIS: o assistente do Mac acompanha os estudos e anota sem abrir a tela ----------
 * Liga com a variável JARVIS_TOKEN_SHA256 no Railway: a impressão digital (SHA-256, em hex) da chave que
 * fica só no Mac do JARVIS. Sem ela, nada disto existe. Os números repetem os "Cálculos" da tela.
 * Desde 13/12/2026 faz tudo o que a tela faz com os estudos: sessões, banco, capítulo e partes do latim,
 * vocabulário (com a revisão), exercícios e metas do violino. Mexe nos mesmos registros que a tela, e
 * cada mudança fica gravada com por: 'jarvis'. Quem decide quando apagar é o lado do JARVIS (palavra-código). */
const JARVIS_SHA = String(process.env.JARVIS_TOKEN_SHA256 || '').trim().toLowerCase();
const JARVIS_HASH = /^[0-9a-f]{64}$/.test(JARVIS_SHA) ? Buffer.from(JARVIS_SHA, 'hex') : null;
function exigirJarvis(req, res, next) {
  if (!JARVIS_HASH) return res.status(404).type('text').send('Página não encontrada.');
  const m = /^Bearer (.+)$/.exec(req.get('Authorization') || '');
  if (!m || !crypto.timingSafeEqual(crypto.createHash('sha256').update(m[1]).digest(), JARVIS_HASH)) {
    try { limitarLogin(req); } catch (e) { return res.status(429).json({ erro: e.message }); }
    falhouLogin(req);
    return res.status(401).json({ erro: 'Chave do JARVIS inválida.' });
  }
  next();
}
const CAPS = ['Imperium Romanum', 'Familia Romana', 'Puer improbus', 'Dominus et servi', 'Villa et hortus', 'Via Latina', 'Puella et rosa', 'Taberna Romana', 'Pastor et oves', 'Bestiae et homines', 'Corpus humanum', 'Miles Romanus', 'Annus et menses', 'Novus dies', 'Magister et discipuli', 'Tempestas', 'Numeri difficiles', 'Litterae Latinae', 'Maritus et uxor', 'Parentes', 'Pugna discipulorum', 'Cave canem', 'Epistula magistri', 'Puer aegrotus', 'Theseus et Minotaurus', 'Daedalus et Icarus', 'Res rusticae', 'Pericula maris', 'Navigare necesse est', 'Convivium', 'Inter pocula', 'Classis Romana', 'Exercitus Romanus', 'De arte poetica', 'Ars grammatica'];
const PARTES = [['l1', 'Lectio I'], ['l2', 'Lectio II'], ['l3', 'Lectio III'], ['gram', 'Grammatica Latina'], ['pa', 'Pensum A'], ['pb', 'Pensum B'], ['pc', 'Pensum C']];
const AREAS = ['trabalho', 'intelectual', 'religioso', 'outros'];
function areasValidas() { const a = (docDe('estado/geral') || {}).areas; return Array.isArray(a) && a.length ? a.map(x => x.id) : AREAS; }
function areaPadrao() { const l = areasValidas(); return l.includes('intelectual') ? 'intelectual' : l[0]; }
const TIPOS = ['video', 'livro', 'artigo', 'curso', 'tema', 'outro'];
function somaDias(iso, n) { const [y, m, d] = iso.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); }
function segundaDe(iso) { const [y, m, d] = iso.split('-').map(Number); return somaDias(iso, -((new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7)); }
function colecao(col) { const l = []; for (const p in db.docs) if (p.startsWith(col + '/')) l.push(Object.assign({}, db.docs[p].d, { id: p.slice(col.length + 1) })); return l; }
const docDe = p => (db.docs[p] || {}).d || null;
const somaMin = l => l.reduce((t, s) => t + s.minutos, 0);
function estudos() {
  return { sess: colecao('sessoes').map(s => Object.assign(s, { minutos: Number(s.minutos) || 0 })), banco: colecao('banco'), vocab: colecao('vocab'),
    lat: docDe('estado/latim') || { atual: 1, feitos: {} }, vio: docDe('estado/violino') || { exercicios: [] }, ger: docDe('estado/geral') || { metaLatim: 5, metaViolino: 5 } };
}
const jarvis = express.Router();
jarvis.use(exigirJarvis);
jarvis.get('/resumo', (req, res) => {
  const e = estudos(), hoje = hojeNoFuso(), seg = segundaDe(hoje), dias = {};
  e.sess.forEach(s => { dias[s.data] = 1; });
  let d = dias[hoje] ? hoje : somaDias(hoje, -1), seq = 0; while (dias[d]) { seq++; d = somaDias(d, -1); }
  const de = (p, f) => e.sess.filter(s => s.pratica === p && f(s));
  const cap = Math.max(1, Math.min(35, Number(e.lat.atual) || 1)), feitos = (e.lat.feitos || {})[String(cap)] || {}, prox = PARTES.find(p => !feitos[p[0]]);
  const hist = id => e.sess.flatMap(s => (s.itens || []).filter(i => i.ex === id).map(i => ({ data: s.data, bpm: i.bpm }))).sort((a, b) => a.data.localeCompare(b.data));
  const fila = e.banco.filter(b => b.status === 'fila' || b.status === 'estudando'), ultRev = e.ger.ultimaRevisao;
  res.json({ hoje, sequenciaDias: seq,
    latim: { minutosHoje: somaMin(de('latim', s => s.data === hoje)), metaDia: Number(e.ger.metaLatim) || 5, minutosSemana: somaMin(de('latim', s => s.data >= seg)),
      capitulo: cap, nome: CAPS[cap - 1], partesFeitas: PARTES.filter(p => feitos[p[0]]).length, partesTotal: PARTES.length, proximaParte: prox ? prox[1] : null,
      vocabParaRevisar: e.vocab.filter(v => (v.proxima || hoje) <= hoje).length, vocabTotal: e.vocab.length },
    violino: { minutosHoje: somaMin(de('violino', s => s.data === hoje)), metaDia: Number(e.ger.metaViolino) || 5, minutosSemana: somaMin(de('violino', s => s.data >= seg)),
      exercicios: (e.vio.exercicios || []).filter(x => x.ativo !== false).map(x => { const h = hist(x.id), b = h.filter(i => i.bpm); return { nome: x.nome, foco: x.foco || '', bpmMeta: x.bpmMeta || null, ultimoBpm: b.length ? b[b.length - 1].bpm : null, ultimoTreino: h.length ? h[h.length - 1].data : null }; }) },
    banco: { naFila: e.banco.filter(b => b.status === 'fila').length, estudando: e.banco.filter(b => b.status === 'estudando').length,
      daSemana: e.banco.filter(b => b.semana && b.status !== 'concluido' && b.status !== 'arquivado').map(b => b.titulo || b.link),
      revisaoPendente: fila.length > 0 && (!ultRev || somaDias(ultRev, 7) <= hoje) },
    ultimasSessoes: e.sess.sort((a, b) => (b.data + (b.criado || '')).localeCompare(a.data + (a.criado || ''))).slice(0, 6).map(s => ({ data: s.data, pratica: s.pratica, minutos: s.minutos, notas: s.notas || '' })) });
});
jarvis.get('/banco', (req, res) => {
  const q = req.query, st = ['fila', 'estudando', 'concluido', 'arquivado'].includes(q.status) ? q.status : null, busca = normNome(q.busca || '');
  const l = estudos().banco.filter(b => (st ? b.status === st : b.status !== 'arquivado') && (!q.area || b.area === q.area) && (!busca || normNome((b.titulo || '') + ' ' + (b.link || '')).includes(busca)))
    .sort((a, b) => String(b.criado || '').localeCompare(String(a.criado || '')));
  res.json({ total: l.length, itens: l.slice(0, 80).map(b => ({ id: b.id, titulo: b.titulo, link: b.link || '', area: b.area, tipo: b.tipo, prioridade: b.prioridade, status: b.status, semana: !!b.semana })) });
});
jarvis.post('/sessoes', rota((req, res) => {
  const b = req.body || {}, pratica = b.pratica, minutos = parseInt(b.minutos, 10), data = b.data ? String(b.data) : hojeNoFuso();
  if (!['latim', 'violino'].includes(pratica)) throw new Erro('Prática: latim ou violino.');
  if (!(minutos > 0 && minutos <= 600)) throw new Erro('Minutos entre 1 e 600.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(data)) throw new Erro('Data no formato AAAA-MM-DD.');
  const s = { pratica, data, minutos, notas: String(b.notas || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 500), criado: new Date().toISOString(), via: 'jarvis' };
  if (pratica === 'latim') { s.cap = Math.max(1, Math.min(35, parseInt(b.cap, 10) || Number((docDe('estado/latim') || {}).atual) || 1)); s.partes = []; }
  else {   // os exercícios feitos, como a tela grava, para o "último treino" de cada um andar
    const validos = new Set(((docDe('estado/violino') || {}).exercicios || []).map(e => e.id));
    s.itens = (Array.isArray(b.itens) ? b.itens : []).filter(i => i && validos.has(i.ex)).slice(0, 30)
      .map(i => { const it = { ex: i.ex }, min = Number(i.minutos), bpm = parseInt(i.bpm, 10); if (min > 0 && min <= 600) it.minutos = min; if (bpm >= 30 && bpm <= 240) it.bpm = bpm; return it; });
  }
  const sid = novoId('j'); escrever(caminho('sessoes', sid), s, 'jarvis');
  res.json({ ok: true, sessao: Object.assign({ id: sid }, s) });
}));
jarvis.post('/banco', rota((req, res) => {
  const b = req.body || {}, link = String(b.link || '').trim().slice(0, 500), titulo = String(b.titulo || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 200);
  if (!titulo && !link) throw new Erro('Diga o título ou o link do estudo.');
  if (link && !/^https?:\/\//.test(link)) throw new Erro('O link precisa começar com http.');
  const tipo = TIPOS.includes(b.tipo) ? b.tipo : /youtu\.?be|vimeo|instagram|tiktok/.test(link) ? 'video' : link ? 'artigo' : 'tema';
  const item = { titulo, link, area: areasValidas().includes(b.area) ? b.area : areaPadrao(), tipo, prioridade: ['alta', 'media', 'baixa'].includes(b.prioridade) ? b.prioridade : 'media',
    status: 'fila', notas: '', semana: false, criado: hojeNoFuso(), via: 'jarvis' };
  const bid = novoId('j'); escrever(caminho('banco', bid), item, 'jarvis');
  res.json({ ok: true, item: Object.assign({ id: bid }, item) });
}));
/* ── Acesso total (13/12/2026): o mesmo que a tela faz, nos mesmos registros ── */
const limpo = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
function dataOk(d) { d = String(d || ''); if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new Erro('Data no formato AAAA-MM-DD.'); return d; }
function docOuErro(col, id, oque) { const p = caminho(col, id); if (!db.docs[p]) throw new Erro(oque, 404); return { p, d: JSON.parse(JSON.stringify(db.docs[p].d)) }; }
const comId = (d, id) => Object.assign({ id }, d);
const PRATICAS = ['latim', 'violino', 'estudo', 'memoria'];
jarvis.get('/sessoes', rota((req, res) => {
  const q = req.query, de = q.de ? dataOk(q.de) : somaDias(hojeNoFuso(), -14), ate = q.ate ? dataOk(q.ate) : null;
  const l = estudos().sess.filter(s => s.data >= de && (!ate || s.data <= ate) && (!q.pratica || s.pratica === q.pratica))
    .sort((a, b) => (b.data + (b.criado || '')).localeCompare(a.data + (a.criado || '')));
  res.json({ total: l.length, minutos: somaMin(l), sessoes: l.slice(0, 200).map(s => ({ id: s.id, data: s.data, pratica: s.pratica, minutos: s.minutos, notas: s.notas || '', cap: s.cap || null, titulo: s.titulo || '', via: s.via || '' })) });
}));
jarvis.patch('/sessoes/:id', rota((req, res) => {
  const { p, d } = docOuErro('sessoes', req.params.id, 'Sessão não encontrada.'), b = req.body || {};
  if (b.minutos !== undefined) { const m = parseInt(b.minutos, 10); if (!(m > 0 && m <= 600)) throw new Erro('Minutos entre 1 e 600.'); d.minutos = m; }
  if (b.data !== undefined) d.data = dataOk(b.data);
  if (b.notas !== undefined) d.notas = limpo(b.notas, 500);
  if (b.pratica !== undefined) { if (!PRATICAS.includes(b.pratica)) throw new Erro('Prática: ' + PRATICAS.join(', ') + '.'); d.pratica = b.pratica; }
  if (b.cap !== undefined && d.pratica === 'latim') d.cap = Math.max(1, Math.min(35, parseInt(b.cap, 10) || 1));
  escrever(p, d, 'jarvis');
  res.json({ ok: true, sessao: comId(d, req.params.id) });
}));
jarvis.delete('/sessoes/:id', rota((req, res) => {
  const { p, d } = docOuErro('sessoes', req.params.id, 'Sessão não encontrada.');
  escrever(p, null, 'jarvis');
  res.json({ ok: true, apagada: comId(d, req.params.id) });
}));
jarvis.get('/banco/:id', rota((req, res) => res.json(comId(docOuErro('banco', req.params.id, 'Item não encontrado.').d, req.params.id))));
jarvis.patch('/banco/:id', rota((req, res) => {
  const { p, d } = docOuErro('banco', req.params.id, 'Item não encontrado.'), b = req.body || {};
  if (b.titulo !== undefined) d.titulo = limpo(b.titulo, 200);
  if (b.link !== undefined) { const l = String(b.link || '').trim().slice(0, 500); if (l && !/^https?:\/\//.test(l)) throw new Erro('O link precisa começar com http.'); d.link = l; }
  if (!d.titulo && !d.link) throw new Erro('O item precisa de título ou link.');
  if (b.area !== undefined) { if (!areasValidas().includes(b.area)) throw new Erro('Área: ' + areasValidas().join(', ') + '.'); d.area = b.area; }
  if (b.tipo !== undefined) { if (!TIPOS.includes(b.tipo)) throw new Erro('Tipo: ' + TIPOS.join(', ') + '.'); d.tipo = b.tipo; }
  if (b.prioridade !== undefined) { if (!['alta', 'media', 'baixa'].includes(b.prioridade)) throw new Erro('Prioridade: alta, media ou baixa.'); d.prioridade = b.prioridade; }
  if (b.notas !== undefined) d.notas = String(b.notas || '').slice(0, 20000);
  if (b.semana !== undefined) { d.semana = !!b.semana; if (d.semana && d.status === 'fila') d.status = 'estudando'; }   // como o botão "esta semana" da tela
  if (b.status !== undefined) {
    if (!['fila', 'estudando', 'concluido', 'arquivado'].includes(b.status)) throw new Erro('Estado: fila, estudando, concluido ou arquivado.');
    d.status = b.status; if (d.status === 'concluido') { if (!d.concluido) d.concluido = hojeNoFuso(); d.semana = false; }
  }
  escrever(p, d, 'jarvis');
  res.json({ ok: true, item: comId(d, req.params.id) });
}));
jarvis.delete('/banco/:id', rota((req, res) => {
  const { p, d } = docOuErro('banco', req.params.id, 'Item não encontrado.');
  escrever(p, null, 'jarvis');
  res.json({ ok: true, apagado: comId(d, req.params.id) });
}));
// o botão "Revisei a fila" da tela
jarvis.post('/banco/revisao', rota((req, res) => {
  const g = Object.assign({ metaLatim: 5, metaViolino: 5 }, docDe('estado/geral') || {}); g.ultimaRevisao = hojeNoFuso();
  escrever('estado/geral', g, 'jarvis');
  res.json({ ok: true, ultimaRevisao: g.ultimaRevisao });
}));
/* latim: capítulo atual e as partes feitas de cada capítulo (Lectio I-III, Grammatica, Pensa A-C) */
function respostaLatim() {
  const L = docDe('estado/latim') || { atual: 1, feitos: {} }, cap = Math.max(1, Math.min(35, Number(L.atual) || 1));
  const caps = []; for (let c = 1; c <= 35; c++) { const f = (L.feitos || {})[String(c)] || {}, n = PARTES.filter(x => f[x[0]]).length; if (n || c === cap) caps.push({ capitulo: c, nome: CAPS[c - 1], feitas: PARTES.filter(x => f[x[0]]).map(x => x[0]), faltam: PARTES.filter(x => !f[x[0]]).map(x => x[0]) }); }
  return { capitulo: cap, nome: CAPS[cap - 1], partes: PARTES.map(x => ({ id: x[0], nome: x[1] })), capitulos: caps };
}
jarvis.get('/latim', (req, res) => res.json(respostaLatim()));
jarvis.patch('/latim', rota((req, res) => {
  const b = req.body || {}, L = Object.assign({ atual: 1, feitos: {} }, JSON.parse(JSON.stringify(docDe('estado/latim') || {})));
  L.feitos = L.feitos || {};
  if (b.capitulo !== undefined) { const c = parseInt(b.capitulo, 10); if (!(c >= 1 && c <= 35)) throw new Erro('Capítulo entre 1 e 35.'); L.atual = c; }
  if (b.parte !== undefined) {
    if (!PARTES.some(x => x[0] === b.parte)) throw new Erro('Parte: ' + PARTES.map(x => x[0]).join(', ') + '.');
    const c = String(parseInt(b.cap, 10) || L.atual); if (!(Number(c) >= 1 && Number(c) <= 35)) throw new Erro('Capítulo entre 1 e 35.');
    L.feitos[c] = L.feitos[c] || {}; L.feitos[c][b.parte] = b.feita !== false;
  }
  if (b.capitulo === undefined && b.parte === undefined) throw new Erro('Mande capitulo, ou parte (com cap e feita).');
  escrever('estado/latim', L, 'jarvis');
  res.json(respostaLatim());
}));
/* vocabulário: as caixas e os intervalos da revisão da tela (acertou sobe de caixa; errou volta e fica para amanhã) */
const INTERVALOS = [1, 2, 4, 7, 15, 30, 60];
const vocResumo = v => ({ id: v.id, latim: v.latim, pt: v.pt, idioma: v.idioma || 'la', cap: v.cap, caixa: v.caixa || 0, proxima: v.proxima || null, revisado: v.revisado || null });
jarvis.get('/vocab', rota((req, res) => {
  const q = req.query, hoje = hojeNoFuso(), busca = normNome(q.busca || '');
  let l = estudos().vocab;
  if (q.vencidas === '1') l = l.filter(v => (v.proxima || hoje) <= hoje);
  if (q.cap) l = l.filter(v => String(v.cap) === String(q.cap));
  if (busca) l = l.filter(v => normNome(v.latim + ' ' + v.pt).includes(busca));
  l.sort((a, b) => String(a.latim).localeCompare(String(b.latim)));
  res.json({ hoje, total: l.length, paraRevisar: estudos().vocab.filter(v => (v.proxima || hoje) <= hoje).length, palavras: l.slice(0, 300).map(vocResumo) });
}));
jarvis.post('/vocab', rota((req, res) => {
  const b = req.body || {}, pt = b.idioma === 'pt', hoje = hojeNoFuso();
  const v = { latim: limpo(b.latim, 200), pt: limpo(b.pt, 500), cap: pt ? -1 : Math.max(1, Math.min(35, parseInt(b.cap, 10) || Number((docDe('estado/latim') || {}).atual) || 1)), caixa: 0, proxima: hoje, criado: hoje, via: 'jarvis' };
  if (pt) v.idioma = 'pt';
  if (!v.latim || !v.pt) throw new Erro('A palavra precisa do termo (latim) e do significado (pt).');
  const id = novoId('j'); escrever(caminho('vocab', id), v, 'jarvis');
  res.json({ ok: true, palavra: vocResumo(comId(v, id)) });
}));
jarvis.patch('/vocab/:id', rota((req, res) => {
  const { p, d } = docOuErro('vocab', req.params.id, 'Palavra não encontrada.'), b = req.body || {};
  if (b.latim !== undefined) d.latim = limpo(b.latim, 200);
  if (b.pt !== undefined) d.pt = limpo(b.pt, 500);
  if (!d.latim || !d.pt) throw new Erro('A palavra precisa do termo e do significado.');
  if (b.cap !== undefined && d.idioma !== 'pt') d.cap = Math.max(1, Math.min(35, parseInt(b.cap, 10) || 1));
  escrever(p, d, 'jarvis');
  res.json({ ok: true, palavra: vocResumo(comId(d, req.params.id)) });
}));
jarvis.post('/vocab/:id/revisao', rota((req, res) => {
  const { p, d } = docOuErro('vocab', req.params.id, 'Palavra não encontrada.'), hoje = hojeNoFuso(), ok = !!(req.body || {}).acertou;
  if (ok) { d.caixa = Math.min(6, (d.caixa || 0) + 1); d.proxima = somaDias(hoje, INTERVALOS[d.caixa]); }
  else { d.caixa = 0; d.proxima = somaDias(hoje, 1); }
  d.revisado = hoje;
  escrever(p, d, 'jarvis');
  res.json({ ok: true, palavra: vocResumo(comId(d, req.params.id)) });
}));
jarvis.delete('/vocab/:id', rota((req, res) => {
  const { p, d } = docOuErro('vocab', req.params.id, 'Palavra não encontrada.');
  escrever(p, null, 'jarvis');
  res.json({ ok: true, apagada: vocResumo(comId(d, req.params.id)) });
}));
/* violino: exercícios (nome, foco, BPM meta, minutos do plano, ativo) e metas do dia */
const exResumo = x => ({ id: x.id, nome: x.nome, foco: x.foco || '', bpmMeta: x.bpmMeta || null, minutos: x.minutos == null ? null : x.minutos, ativo: x.ativo !== false });
const vioAtual = () => { const V = JSON.parse(JSON.stringify(docDe('estado/violino') || { exercicios: [] })); V.exercicios = V.exercicios || []; return V; };
function camposEx(e, b) {
  if (b.nome !== undefined) { e.nome = limpo(b.nome, 120); if (!e.nome) throw new Erro('O exercício precisa de nome.'); }
  if (b.foco !== undefined) e.foco = limpo(b.foco, 300);
  if (b.bpmMeta !== undefined) e.bpmMeta = parseInt(b.bpmMeta, 10) || null;
  if (b.minutos !== undefined) e.minutos = Math.max(0, Math.min(240, Number(b.minutos) || 0));
  if (b.ativo !== undefined) e.ativo = !!b.ativo;
}
jarvis.get('/violino', (req, res) => { const g = docDe('estado/geral') || {}; res.json({ metaDia: Number(g.metaViolino) || 5, exercicios: vioAtual().exercicios.map(exResumo) }); });
jarvis.post('/violino/exercicios', rota((req, res) => {
  const V = vioAtual(), e = { id: novoId('j'), nome: '', foco: '', bpmMeta: null, ativo: true };
  camposEx(e, Object.assign({ nome: '' }, req.body || {}));
  V.exercicios.push(e); escrever('estado/violino', V, 'jarvis');
  res.json({ ok: true, exercicio: exResumo(e) });
}));
function acharEx(V, id) { const e = V.exercicios.find(x => x.id === id || normNome(x.nome) === normNome(id)); if (!e) throw new Erro('Exercício não encontrado.', 404); return e; }
jarvis.patch('/violino/exercicios/:id', rota((req, res) => {
  const V = vioAtual(), e = acharEx(V, req.params.id); camposEx(e, req.body || {});
  escrever('estado/violino', V, 'jarvis');
  res.json({ ok: true, exercicio: exResumo(e) });
}));
jarvis.delete('/violino/exercicios/:id', rota((req, res) => {
  const V = vioAtual(), e = acharEx(V, req.params.id); V.exercicios = V.exercicios.filter(x => x !== e);
  escrever('estado/violino', V, 'jarvis');
  res.json({ ok: true, apagado: exResumo(e) });
}));
jarvis.patch('/metas', rota((req, res) => {
  const b = req.body || {}, g = Object.assign({ metaLatim: 5, metaViolino: 5 }, JSON.parse(JSON.stringify(docDe('estado/geral') || {})));
  const ok = v => { const n = Number(v); if (!(n >= 0 && n <= 600)) throw new Erro('Meta em minutos, de 0 a 600.'); return n; };
  if (b.latim !== undefined) g.metaLatim = ok(b.latim);
  if (b.violino !== undefined) g.metaViolino = ok(b.violino);
  escrever('estado/geral', g, 'jarvis');
  res.json({ ok: true, metaLatim: g.metaLatim, metaViolino: g.metaViolino, areas: areasValidas() });
}));
app.use('/api/jarvis', jarvis);

/* Confere a tradução com o Claude uma única vez: a frase fica guardada e não é consultada de novo. */
if (claude && !((db.eneida || {})['1:1'] || {}).texto_macrons) {
  analiseDoVerso(1, 0).then(d => console.log('[eneida] teste ok: ' + d.texto_macrons + ' · ' + d.traducao + ' · ' + d.palavras.map(p => p.forma + '=' + p.classe + '/' + p.caso).join(' ') + ' · escansão: ' + (d.silabas.length ? d.silabas.map(s => s.texto + (s.longa ? '–' : 'u') + (s.fim_do_pe ? ' |' : '')).join(' ') : 'sem')))
    .catch(e => console.error('[eneida] teste falhou: ' + (e.status || '') + ' ' + e.message));
}
/* Fala: a mesma voz lê o verso com a pronúncia reconstituída e as vogais longas marcadas. */
app.get('/api/eneida/fala/:livro/:verso', exigir, rota(async (req, res) => {
  const livro = parseInt(req.params.livro, 10), rot = String(req.params.verso || '');
  if (!(livro >= 1 && livro <= 12)) throw new Erro('Livro de 1 a 12.');
  const idx = livroEneida(livro).findIndex(x => x[0] === rot);
  if (idx < 0) throw new Erro('Verso não encontrado.', 404);
  const k = livro + ':' + rot;
  let texto = livroEneida(livro)[idx][1];
  if (((db.eneida || {})[k] || {}).texto_macrons) texto = db.eneida[k].texto_macrons;
  else if (claude) { if (!emCursoEneida.has(k)) contarUso(); texto = (await analiseDoVerso(livro, idx)).texto_macrons || texto; }
  const c = modCanto();
  if (!c) throw new Erro('A voz não está disponível neste servidor.', 503);
  const marcado = texto !== livroEneida(livro)[idx][1];
  const arq = path.join(CANTO_DIR, 'fala-v' + c.VERSAO + (marcado ? '' : '-sem') + '-' + livro + '-' + rot + '.wav');
  if (!fs.existsSync(arq)) { fs.mkdirSync(CANTO_DIR, { recursive: true }); fs.writeFileSync(arq + '.tmp', c.falar(texto)); fs.renameSync(arq + '.tmp', arq); }
  res.set({ 'Content-Type': 'audio/wav', 'Cache-Control': 'private, max-age=86400' });
  res.send(fs.readFileSync(arq));
}));

/* Confere, uma vez, se a voz cantada funciona neste servidor: gera o canto do primeiro verso, se ainda não existir. */
setTimeout(() => {
  try {
    const d = (db.eneida || {})['1:1'], c = d && d.texto_macrons && d.silabas && d.silabas.length ? modCanto() : null;
    if (!c) return;
    const arq = path.join(CANTO_DIR, 'v' + c.VERSAO + '-1-1.wav');
    if (fs.existsSync(arq)) return;
    const t = Date.now(), wav = c.cantar(d.silabas);
    fs.mkdirSync(CANTO_DIR, { recursive: true }); fs.writeFileSync(arq, wav);
    console.log('[canto] teste ok: verso 1 cantado em ' + (Date.now() - t) + ' ms, ' + ((wav.length - 44) / 2 / 22050).toFixed(1) + ' s de áudio');
  } catch (e) { console.error('[canto] teste falhou: ' + e.message); }
}, 20000);
const FRASE_TESTE = 'Via Appia longa est.';
if (claude && !(((db.dicionario || {})[chaveDic('ampulheta')]) || {}).concreto) {
  consultarClaude('ampulheta').then(comImagem).then(d => { db.dicionario = db.dicionario || {}; if (d.encontrado) { db.dicionario[chaveDic('ampulheta')] = d; gravar(); } console.log('[imagem] teste ok: ' + d.termo + ' · concreto=' + d.concreto + ' · ' + (d.imagem ? d.imagem.url : 'sem imagem')); })
    .catch(e => console.error('[imagem] teste falhou: ' + (e.status || '') + ' ' + e.message));
}
if (claude && !(db.correcoes || {})['teste']) {
  chamarClaude(PEDIDO_CORRECAO, 'Enunciado:\nVia Appia long__ est.\n\nResposta do aluno:\nVia Appia longus est.', FORMATO_CORRECAO, 'medium', 6000)
    .then(d => { db.correcoes = db.correcoes || {}; db.correcoes.teste = d; gravar(); console.log('[correcao] teste ok: correto=' + d.correto + ' · ' + d.resumo + ' · ' + (d.erros[0] ? d.erros[0].trecho + ' -> ' + d.erros[0].correcao : '')); })
    .catch(e => console.error('[correcao] teste falhou: ' + (e.status || '') + ' ' + e.message));
}
if (claude && !(db.dicionario || {})[chaveDic(FRASE_TESTE)]) {
  consultarClaude(FRASE_TESTE).then(d => { db.dicionario = db.dicionario || {}; if (d.encontrado) { db.dicionario[chaveDic(FRASE_TESTE)] = d; gravar(); } console.log('[dicionario] teste ok: ' + d.tipo + ' = ' + d.traducao); })
    .catch(e => console.error('[dicionario] teste falhou: ' + (e.status || '') + ' ' + e.message));
}

app.use((req, res) => res.status(404).type('text').send('Página não encontrada.'));

app.listen(PORTA, () => {
  console.log('Scriptorium rodando na porta ' + PORTA + ' · dados em ' + DADOS + (dadosPersistentes() ? '' : ' (ATENÇÃO: sem disco; os dados somem a cada atualização)'));
});
