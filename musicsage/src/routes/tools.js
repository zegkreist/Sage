/**
 * Rotas de integração com ferramentas externas do monorepo:
 *   POST /api/tools/stormbringer/search        — busca torrents de música
 *   POST /api/tools/stormbringer/search/movie  — busca torrents de filme
 *   POST /api/tools/stormbringer/search/series — busca torrents de série
 *   GET  /api/tools/stormbringer/feeds         — lista feeds RSS configurados
 *   GET  /api/tools/stormbringer/feeds/browse  — últimos itens dos feeds ativos
 *   GET  /api/tools/stormbringer/feeds/check   — verifica novos lançamentos dos artistas monitorados
 *   GET  /api/tools/stormbringer/tracked       — lista artistas monitorados
 *   POST /api/tools/stormbringer/tracked       — adiciona artista ao monitoramento
 *   POST /api/tools/stormbringer/download      — baixa torrent de música por magnet
 *   POST /api/tools/stormbringer/download/media — baixa torrent de filme/série por magnet
 *   POST /api/tools/tidecaller/download        — inicia download via TideCaller/streamrip
 *   GET  /api/tools/tidecaller/track/search    — busca faixas no Tidal por texto
 *   POST /api/tools/tidecaller/download-url    — baixa álbum OU faixa por link do Tidal
 *   POST /api/tools/tidecaller/album/download-url — alias legado do anterior
 *   POST /api/tools/transporter/run            — move downloads para o Plex
 */
import { randomUUID } from "crypto";
import { readFileSync, readdirSync, existsSync, mkdirSync, writeFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";
import { spawn, execFile } from "child_process";
import http from "http";
import https from "https";
import { logger } from "../logger.js";
import axios from "axios";
import { TransportQueue } from "../../../agents/Transporter/src/queue.js";

const _httpsAgent = new https.Agent({ rejectUnauthorized: false });

/**
 * Faz um GET seguindo redirects manualmente.
 * Se o redirect aponta para magnet:, retorna { magnet }.
 * Caso contrário, retorna o Buffer do corpo da resposta final.
 */
function _httpGetFollowMagnet(url, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    if (redirectsLeft < 0) return reject(new Error("Too many redirects"));
    const lib = url.startsWith("https") ? https : http;
    const opts = url.startsWith("https") ? { rejectUnauthorized: false } : {};
    const req = lib.get(url, opts, (res) => {
      const { statusCode, headers } = res;
      if (statusCode >= 300 && statusCode < 400 && headers.location) {
        const loc = headers.location;
        res.destroy();
        logger.info("SERVER", `Redirect ${statusCode} → ${loc.slice(0, 120)}`);
        if (loc.startsWith("magnet:")) return resolve({ magnet: loc });
        // Redirect relativo → absoluto
        const next = loc.startsWith("http") ? loc : new URL(loc, url).toString();
        return resolve(_httpGetFollowMagnet(next, redirectsLeft - 1));
      }
      if (statusCode < 200 || statusCode >= 300) {
        res.destroy();
        return reject(new Error(`HTTP ${statusCode}`));
      }
      const chunks = [];
      res.on("data", c => chunks.push(c));
      res.on("end", () => resolve({ buffer: Buffer.concat(chunks) }));
      res.on("error", reject);
    });
    // Mesmo timeout usado na busca do Jackett (torrentSearch.js) — o download do
    // .torrent passa pelo mesmo proxy até o indexer/tracker de origem, que pode
    // ser igualmente lento.
    req.setTimeout(55_000, () => { req.destroy(new Error("timeout")); });
    req.on("error", reject);
  });
}

// Resolve um torrent id: magnet links passam direto;
// URLs de .torrent são baixadas server-side com controle de redirect para magnet:.
async function resolveTorrentId(id) {
  if (!id) return id;
  const s = id.trim();
  if (s.startsWith("magnet:")) return s;
  if (s.startsWith("http://") || s.startsWith("https://")) {
    logger.info("SERVER", `Resolvendo .torrent via URL: ${s.slice(0, 120)}`);
    try {
      const result = await _httpGetFollowMagnet(s);
      if (result.magnet) {
        logger.info("SERVER", `Jackett retornou magnet via redirect`);
        return result.magnet;
      }
      logger.info("SERVER", `Buffer .torrent obtido: ${result.buffer.byteLength} bytes`);
      return result.buffer;
    } catch (e) {
      const hint = e.message === "timeout"
        ? " — indexer do Jackett provavelmente lento/travado, rode scripts/test-jackett.js --agg para achar qual"
        : "";
      throw new Error(`Falha ao baixar .torrent (${e.message})${hint} — ${s.slice(0, 120)}`);
    }
  }
  return s;
}

const __dirname = dirname(fileURLToPath(import.meta.url));
// Caminhos absolutos para os agents irmãos no monorepo
// Em container: sobrepõe com as env vars *_DIR
const STORMBRINGER_DIR = process.env.STORMBRINGER_DIR || join(__dirname, "../../../agents/Stormbringer");
const TIDECALLER_DIR   = process.env.TIDECALLER_DIR   || join(__dirname, "../../../agents/TideCaller");
const TRANSPORTER_DIR  = process.env.TRANSPORTER_DIR  || join(__dirname, "../../../agents/Transporter");

// Carrega config do Stormbringer com paths resolvidos em absoluto
function loadStormbringerConfig() {
  try {
    const raw = JSON.parse(readFileSync(join(STORMBRINGER_DIR, "config.json"), "utf8"));
    // Resolver paths relativos para absolutos
    const dl = raw.downloads;
    raw.downloads = {
      baseDir:   resolve(STORMBRINGER_DIR, dl.baseDir),
      movies:    resolve(STORMBRINGER_DIR, dl.movies),
      series:    resolve(STORMBRINGER_DIR, dl.series),
      music:     resolve(STORMBRINGER_DIR, dl.music),
      stateFile: dl.stateFile ? resolve(STORMBRINGER_DIR, dl.stateFile) : join(STORMBRINGER_DIR, ".download-state.json"),
    };
    if (raw.music?.trackerFile) {
      raw.music.trackerFile = resolve(STORMBRINGER_DIR, raw.music.trackerFile);
    }
    if (raw.series?.trackerFile) {
      raw.series.trackerFile = resolve(STORMBRINGER_DIR, raw.series.trackerFile);
    }
    return raw;
  } catch (err) {
    // Config ausente/corrompido não pode derrubar o boot do servidor —
    // features que dependem dele falham na hora de uso, não no startup
    logger.warn("SERVER", `Stormbringer config.json indisponível (${err.message}) — usando defaults`);
    return {
      downloads: {
        baseDir:   join(STORMBRINGER_DIR, "downloads"),
        movies:    join(STORMBRINGER_DIR, "downloads", "filmes"),
        series:    join(STORMBRINGER_DIR, "downloads", "series"),
        music:     join(STORMBRINGER_DIR, "downloads", "musicas"),
        stateFile: join(STORMBRINGER_DIR, ".download-state.json"),
      },
    };
  }
}

// Lazy-load do singleton TorrentSearch do Stormbringer
let _torrentSearch = null;
async function getTorrentSearch() {
  if (!_torrentSearch) {
    const mod = await import("../../../agents/Stormbringer/src/torrentSearch.js");
    _torrentSearch = mod.default;
    _torrentSearch.setLogger((level, msg) => logger[level]("STORMBRINGER", msg));
  }
  return _torrentSearch;
}

// Lazy-load da classe MusicFeedTracker (não é singleton — instanciar por chamada)
let _MusicFeedTracker = null;
async function getMusicFeedTracker() {
  if (!_MusicFeedTracker) {
    const mod = await import("../../../agents/Stormbringer/src/musicFeedTracker.js");
    _MusicFeedTracker = mod.default;
  }
  return _MusicFeedTracker;
}

// Singleton do DownloadManager — persiste pelo ciclo de vida do processo
let _DownloadManagerClass = null;
let _dmInstance = null;
async function getDmInstance() {
  if (!_DownloadManagerClass) {
    const mod = await import("../../../agents/Stormbringer/src/downloadManager.js");
    _DownloadManagerClass = mod.default;
  }
  if (!_dmInstance) {
    _dmInstance = new _DownloadManagerClass(loadStormbringerConfig());
    _dmInstance.setLogger((level, msg) => logger[level]("STORMBRINGER", msg));
    // Fila unificada: torrent concluído/falho vai pro histórico e dispara
    // o Transporter automaticamente (se o toggle estiver ligado).
    // Fix: enfileira SOMENTE o item concluído (não varre a pasta geral —
    // isso movia arquivos parciais de outros torrents em andamento).
    // Guard B: se ainda há torrent baixando, a fila adia o transporte.
    _dmInstance.on("completed", (ti) => {
      _pushQueueHistory({ source: "torrent", id: ti?.infoHash, title: ti?.name, status: "done" });
      _resolveHermes(ti?.metadata?.hermesId, ti?.name, "torrent");
      if (!_autoTransporter) return;
      const typeMap = { music: "music", movie: "movies", movies: "movies", series: "series", tv: "series" };
      const target = typeMap[ti?.type];
      if (!target) return;
      const downloadPath = _dmInstance.getDownloadPath(ti?.type);
      const itemPath = ti?.name ? join(downloadPath, ti.name) : downloadPath;
      getAutoTransporterQueue().enqueue({ type: target, path: itemPath });
    });
    _dmInstance.on("error", ({ torrentInfo, error } = {}) => {
      _pushQueueHistory({
        source: "torrent", id: torrentInfo?.infoHash, title: torrentInfo?.name, status: "error",
        error: String(error?.message || error || "").slice(0, 200),
      });
    });
  }
  return _dmInstance;
}

// ── TorrentBatchService — jobs multi-item do Stormbringer (disparo direto) ──
let _torrentBatch = null;
async function getTorrentBatch() {
  if (!_torrentBatch) {
    const dm = await getDmInstance();
    const { default: TorrentBatchService } = await import("../services/TorrentBatchService.js");
    _torrentBatch = new TorrentBatchService(dm, {
      log: (level, msg) => logger[level]("STORMBRINGER", msg),
      onItemDone: (hermesId, detail, source) => _resolveHermes(hermesId, detail, source),
    });
    // Eventos do DownloadManager → atualização por infoHash do job certo
    dm.on("completed", (ti) => { if (ti?.infoHash) _torrentBatch.markCompletedByHash(ti.infoHash); });
    dm.on("error", ({ torrentInfo, error } = {}) => {
      if (torrentInfo?.infoHash) _torrentBatch.markErrorByHash(torrentInfo.infoHash, error);
    });
  }
  return _torrentBatch;
}

// Ponte para o canal do Hermes — preenchida por toolsRouter(). Fica no escopo
// de módulo porque o singleton do DownloadManager nasce fora do router.
let _resolveHermes = () => {};

// Sessões OAuth em andamento (limpas após 5 min)
const _oauthSessions = new Map();

// Jobs do TideCaller em andamento / histórico recente (limpos após 30 min)
const _tidalJobs = new Map();
// Processos do TideCaller por jobId (para cancelamento)
const _tidalProcs = new Map();
// Path do state file do Stormbringer
const SB_STATE_FILE = loadStormbringerConfig().downloads.stateFile;

// ── Fila unificada: Transporter rastreado + histórico + toggle ─────────────
const _transporterRuns = new Map();   // id → run {id,type,status,startedAt,...}
const _DATA_DIR = process.env.DATA_DIR || join(__dirname, "../../data");
const _QUEUE_HISTORY_FILE = join(_DATA_DIR, "queue-history.json");
const _SETTINGS_FILE = join(_DATA_DIR, "settings.json");
const _QUEUE_HISTORY_MAX = 100;

function _readJsonSafe(file, fallback) {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return fallback; }
}
function _writeJsonSafe(file, data) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(data, null, 2));
  } catch (err) { logger.warn("SERVER", `Falha ao gravar ${file}: ${err.message}`); }
}
let _autoTransporter = _readJsonSafe(_SETTINGS_FILE, {}).autoTransporter !== false;

// ── Auto-Transporter: fila de eventos + guard de atividade (A + B) ─────────
let _autoTransporterQueue = null;
function getAutoTransporterQueue() {
  if (!_autoTransporterQueue) {
    _autoTransporterQueue = new TransportQueue({
      debounceMs: 30_000,
      manifestFile: join(_DATA_DIR, "auto-transporter-pending.json"),
      // Guard B: NÃO despacha enquanto algum torrent estiver baixando.
      // Mover agora poderia pegar parciais do download ativo (a pasta alvo
      // pode conter arquivos ainda sendo escritos pelo webtorrent).
      hasActiveDownloads: () => {
        try {
          const dm = _dmInstance;
          if (!dm) return false;
          return dm.getActiveTorrents().some((t) => t.status === "downloading");
        } catch {
          return false;
        }
      },
      activeRetryMs: 60_000,
      // Consumo: agrupa por tipo e roda o run.js com --targets (json).
      onDispatch: (groups) => {
        for (const g of groups) {
          const targetsJson = JSON.stringify(g.paths.map((p) => ({ type: g.type, path: p })));
          const run = runTransporter(g.type, { auto: true, targets: targetsJson });
          // Falhou ao despachar (já rodando)? Re-enfileira para tentar depois.
          if (!run) _autoTransporterQueue.requeue([g]);
        }
      },
      onLog: (msg, data) => logger.info("SERVER", `AutoTransporter: ${msg}${data ? ` — ${JSON.stringify(data)}` : ""}`),
    });
  }
  return _autoTransporterQueue;
}


function _pushQueueHistory(entry) {
  const hist = _readJsonSafe(_QUEUE_HISTORY_FILE, []);
  hist.unshift({ ...entry, finishedAt: entry.finishedAt || new Date().toISOString() });
  _writeJsonSafe(_QUEUE_HISTORY_FILE, hist.slice(0, _QUEUE_HISTORY_MAX));
}

/** Executa o Transporter rastreado (status + histórico). Dedup por target.
 *  opts.targets: JSON string de [{type,path}] — modo alvo (só itens concluídos). */
function runTransporter(type, { auto = false, targets = null } = {}) {
  for (const r of _transporterRuns.values()) {
    if (r.status === "running" && r.type === type) {
      logger.info("SERVER", `Transporter (${type}) já em andamento — gatilho ${auto ? "automático" : "manual"} ignorado`);
      return null;
    }
  }
  const flagMap = { music: ["--music"], movies: ["--movies"], series: ["--series"], all: [] };
  const flags = targets ? ["--targets", targets] : (flagMap[type] ?? ["--music"]);
  const id = randomUUID();
  const run = {
    id, source: "transporter", type,
    title: `Transporter — ${type}`,
    status: "running",
    startedAt: new Date().toISOString(),
    finishedAt: null, exitCode: null, lastError: null, auto,
  };
  _transporterRuns.set(id, run);
  const _dl = process.env.DOWNLOADS_DIR || "/downloads";
  const _media = process.env.PLEX_MEDIA_PATH || "/media";
  logger.info("SERVER", `Transporter (${type}, ${auto ? "auto" : "manual"}) — origem: ${_dl} → destino: ${_media}`);

  const child = spawn("node", ["src/run.js", ...flags], {
    cwd: TRANSPORTER_DIR,
    env: { ...process.env, DOWNLOADS_DIR: _dl, PLEX_MEDIA_PATH: _media },
    stdio: ["ignore", "ignore", "pipe"],
    detached: true,
  });
  let stderrTail = "";
  child.stderr?.on("data", c => { stderrTail = (stderrTail + c.toString()).slice(-500); });
  child.on("close", (code) => {
    run.finishedAt = new Date().toISOString();
    run.exitCode = code;
    run.status = code === 0 ? "done" : "error";
    if (code !== 0) run.lastError = stderrTail.trim() || `exit ${code}`;
    logger.info("SERVER", `Transporter (${type}) ${run.status} código=${code}`);
    _pushQueueHistory({ source: "transporter", id, title: run.title, status: run.status, finishedAt: run.finishedAt, error: run.lastError });
    setTimeout(() => _transporterRuns.delete(id), 30 * 60 * 1000);
  });
  child.on("error", (err) => {
    run.status = "error";
    run.lastError = err.message;
    run.finishedAt = new Date().toISOString();
  });
  child.unref();
  return run;
}

// Python venv do TideCaller.
// Em container o venv pode não existir (deps instaladas no Python do sistema);
// nesse caso cai para o python3 do sistema.
const _TC_VENV_PYTHON = join(TIDECALLER_DIR, ".venv_tidal", "bin", "python3");
const TC_PYTHON = existsSync(_TC_VENV_PYTHON) ? _TC_VENV_PYTHON : "python3";
const TC_QUERY  = join(TIDECALLER_DIR, "scripts", "tidal_query.py");

/**
 * Executa tidal_query.py e resolve com o JSON parseado da última linha.
 *
 * Toda falha vira um Error com causa explícita. A versão anterior resolvia com
 * `{ raw: "<texto>" }` quando a saída não era JSON — e como os chamadores fazem
 * `Array.isArray(data) ? data : []`, uma busca quebrada virava "nenhum
 * resultado" silencioso, indistinguível de uma busca legítima sem resultados.
 */
function tidalQuery(args, timeoutMs = 20000) {
  const cmd = `${args[0]} ${args.slice(1).join(" ")}`.trim();
  const startedAt = Date.now();

  return new Promise((resolve, reject) => {
    const env = { ...process.env, XDG_CONFIG_HOME: join(TIDECALLER_DIR, "config", ".config") };
    logger.debug("TIDAL", `tidal_query.py ${cmd} (python=${TC_PYTHON}, timeout=${timeoutMs}ms)`);

    execFile(TC_PYTHON, [TC_QUERY, ...args], { env, cwd: TIDECALLER_DIR, timeout: timeoutMs }, (err, stdout, stderr) => {
      const ms = Date.now() - startedAt;
      const out = (stdout || "").trim();
      const errOut = (stderr || "").trim();

      // stderr do script é diagnóstico ([WARN] token, config...), não é falha
      // por si — mas some se não for registrado.
      if (errOut) logger.warn("TIDAL", `${cmd} — stderr: ${errOut.slice(-400)}`);

      const fail = (msg) => {
        logger.error("TIDAL", `${cmd} falhou em ${ms}ms — ${msg}`);
        reject(new Error(msg));
      };

      // Processo nem rodou / morreu
      if (err?.code === "ENOENT") {
        return fail(`Python não encontrado em "${TC_PYTHON}" — o venv do TideCaller não existe nesta imagem`);
      }
      if (err?.killed) {
        return fail(`Tempo esgotado (${ms}ms, limite ${timeoutMs}ms) em "${cmd}" — o Tidal ou a rede estão lentos`);
      }

      if (!out) {
        return fail(
          `tidal_query.py não produziu saída (exit ${err?.code ?? 0})`
          + (errOut ? ` — stderr: ${errOut.slice(-300)}` : " e stderr vazio"),
        );
      }

      const last = out.split("\n").filter(Boolean).pop();
      let data;
      try {
        data = JSON.parse(last);
      } catch {
        // Aqui estava o buraco: saída não-JSON virava resultado vazio.
        return fail(
          `saída do tidal_query.py não é JSON — provável erro do Python antes de imprimir o resultado. `
          + `Última linha: ${last.slice(0, 300)}`
          + (errOut ? ` | stderr: ${errOut.slice(-300)}` : ""),
        );
      }

      if (data?.error) return fail(data.error);
      if (err) return fail(`exit ${err.code ?? "?"}: ${errOut.slice(-300) || err.message}`);

      const size = Array.isArray(data) ? `${data.length} resultado(s)` : "objeto";
      logger.debug("TIDAL", `${cmd} ok em ${ms}ms — ${size}`);
      resolve(data);
    });
  });
}

/**
 * Extrai o ID numérico de um link de álbum do Tidal.
 * Aceita tidal.com/album/ID, tidal.com/browse/album/ID, listen.tidal.com/album/ID
 * (com ou sem query string) e também um ID cru colado direto.
 * Retorna null se não for um link de álbum.
 */
function parseTidalAlbumId(url) {
  const s = String(url || "").trim();
  if (/^\d+$/.test(s)) return s;
  const m = s.match(/tidal\.com\/(?:browse\/)?album\/(\d+)/i);
  return m ? m[1] : null;
}

/**
 * Extrai o ID numérico de um link de FAIXA do Tidal.
 * Aceita tidal.com/track/ID, tidal.com/browse/track/ID, listen.tidal.com/track/ID
 * e a forma aninhada listen.tidal.com/album/ALBUM_ID/track/ID.
 * Retorna null se não for um link de faixa.
 *
 * Precisa ser testado ANTES de parseTidalAlbumId: a forma aninhada casa com os
 * dois regexes, e o que o usuário pediu nesse caso é a faixa, não o álbum.
 */
function parseTidalTrackId(url) {
  const s = String(url || "").trim();
  const m = s.match(/tidal\.com\/(?:browse\/)?(?:album\/\d+\/)?track\/(\d+)/i);
  return m ? m[1] : null;
}

/**
 * Registra um job de download do TideCaller e dispara o tidal_query.py em
 * background, atualizando o job conforme as linhas JSON de progresso chegam.
 * Compartilhado pelo download por artista, por link de álbum e por link de faixa.
 *
 * @param {string[]} ids   — IDs de álbum (kind="album") ou de faixa (kind="track")
 * @param {Record<string,string>} meta — id → nome amigável
 * @param {string|null} artistName
 * @param {"album"|"track"} kind
 */
function startTidalJob(ids, meta, artistName, kind = "album", hermesId = null) {
  const isTrack = kind === "track";
  // O campo continua se chamando `albums` porque a UI e a fila unificada já
  // consomem esse nome — `kind` é o que diferencia faixa de álbum.
  const unit = isTrack ? "faixas" : "álbuns";
  const jobId = randomUUID();
  const job = {
    jobId,
    kind,
    hermesId,
    artistName: artistName || null,
    startedAt:  new Date().toISOString(),
    finishedAt: null,
    status: "running",
    albums: ids.map(id => ({ id, name: meta[id] || id, status: "pending" })),
    lastError: null,
  };
  _tidalJobs.set(jobId, job);

  const label = artistName ? `${artistName} (${ids.length} ${unit})` : `${ids.length} ${unit}`;
  logger.info("SERVER", `TideCaller download iniciado — jobId=${jobId} ${label}`);

  const _tcDownloads = join(process.env.DOWNLOADS_DIR || "/downloads", "tidecaller");
  const env = {
    ...process.env,
    XDG_CONFIG_HOME: join(TIDECALLER_DIR, "config", ".config"),
    TIDECALLER_DOWNLOADS: _tcDownloads,
  };
  logger.info("SERVER", `TideCaller download dir: ${_tcDownloads}`);
  const command = isTrack ? "download-tracks" : "download-albums";
  const proc = spawn(TC_PYTHON, [TC_QUERY, command, ...ids], {
    cwd: TIDECALLER_DIR, env, stdio: ["ignore", "pipe", "pipe"],
  });
  _tidalProcs.set(jobId, proc);

  let buf = "";
  proc.stdout.on("data", chunk => {
    buf += chunk.toString();
    const lines = buf.split("\n");
    buf = lines.pop();
    for (const line of lines) {
      const t = line.trim();
      if (!t) continue;
      try {
        const parsed = JSON.parse(t);
        const itemId = isTrack ? parsed.trackId : parsed.albumId;
        if (itemId) {
          const entry = job.albums.find(a => a.id === itemId);
          if (entry) {
            entry.status = parsed.ok ? "done" : "error";
            if (parsed.error) entry.lastError = parsed.error;
            if (parsed.output) entry.output = parsed.output;
            if (parsed.path) entry.path = parsed.path;
            if (parsed.tracksExpected != null) {
              entry.tracksExpected = parsed.tracksExpected;
              entry.tracksDownloaded = parsed.tracksDownloaded;
              entry.complete = parsed.complete;
            }
            const icon = parsed.ok ? "✓" : "✗";
            const what = isTrack ? "faixa" : "álbum";
            const qualityNote = parsed.quality != null ? ` (q=${parsed.quality})` : "";
            const tracksNote = parsed.tracksExpected != null ? ` [${parsed.tracksDownloaded ?? "?"}/${parsed.tracksExpected}]` : "";
            logger.info("SERVER", `TideCaller [${icon}] ${what} jobId=${jobId} id=${itemId} "${entry.name}"${qualityNote}${tracksNote}`);
            if (!parsed.ok && parsed.error) logger.warn("SERVER", `TideCaller erro ${what} ${itemId}: ${parsed.error}`);
            if (parsed.ok && parsed.output)  logger.info("SERVER", `TideCaller saida ${what} ${itemId}: ${parsed.output}`);
          }
        }
        // A linha-resumo final ({done:true}) é ignorada de propósito: ela diz
        // que o processo terminou de enumerar os itens, NÃO que deram certo.
        // Marcar job.status="done" aqui fazia o job aparecer concluído mesmo
        // com todas as faixas/álbuns em erro (e ainda disparava o Transporter
        // à toa) — o status real sai do 'close', pela contagem de itens.
      } catch { /* non-JSON line — ignore */ }
    }
  });
  let _stderrBuf = "";
  proc.stderr.on("data", chunk => { _stderrBuf += chunk.toString(); job.lastError = _stderrBuf.slice(-500); });
  proc.on("close", code => {
    _tidalProcs.delete(jobId);
    job.finishedAt = new Date().toISOString();
    // Albums still "pending" at close: mark as error (if they got no JSON status they didn't download)
    job.albums.forEach(a => { if (a.status === "pending") a.status = "error"; });
    const done  = job.albums.filter(a => a.status === "done").length;
    const error = job.albums.filter(a => a.status === "error").length;
    job.status = job.status === "running" ? (error === 0 && done > 0 ? "done" : "error") : job.status;
    const icon  = job.status === "done" ? "✓" : "✗";
    logger.info("SERVER", `TideCaller download ${icon} jobId=${jobId} ${label} — ok=${done} erros=${error} (código=${code})`);
    if (job.lastError) logger.warn("SERVER", `TideCaller stderr jobId=${jobId}: ${job.lastError}`);
    _pushQueueHistory({ source: "tidal", id: jobId, title: label, status: job.status, finishedAt: job.finishedAt, error: job.lastError });
    // Fila unificada: downloads do Tidal prontos → transporta pra biblioteca
    // (passa pela mesma fila/guard dos torrents — só itens concluídos)
    if (_autoTransporter && job.status === "done") {
      const downloadsRoot = join(process.env.DOWNLOADS_DIR || "/downloads", "tidecaller");
      let transported = 0;
      for (const a of job.albums.filter((x) => x.status === "done")) {
        // FIX: usar o path REAL reportado pelo TideCaller (parsed.path, vindo de
        // _find_album_folder). Antes usava a.output (tail do stdout do streamrip) —
        // linhas de warning viravam "paths" inexistentes e o transporte era um no-op
        // silencioso com exit 0 (Saint Vitus ficou preso em /downloads/tidecaller).
        const p = a.path || a.dir;
        if (p && existsSync(p)) {
          getAutoTransporterQueue().enqueue({ type: "music", path: p });
          transported++;
        } else {
          logger.warn("SERVER", `TideCaller → Transporter: path do álbum "${a.name}" inválido ou inexistente (${p || "vazio"}) — álbum NÃO transportado. Verificar parsed.path do TideCaller.`);
        }
      }
      if (transported === 0) {
        logger.warn("SERVER", `TideCaller job ${jobId}: nenhum álbum com path válido para transportar — nenhum despacho feito.`);
      }
    }
    // Só conclui o pedido do Hermes se deu certo de verdade — item com erro
    // continua no requests.md para ser re-tentado.
    if (job.status === "done") _resolveHermes(job.hermesId, label, "tidal");
    // Limpar após 60 min
    setTimeout(() => _tidalJobs.delete(jobId), 60 * 60 * 1000);
  });
  proc.on("error", err => {
    job.status = "error";
    job.finishedAt = new Date().toISOString();
    job.lastError = err.message;
    logger.error("SERVER", `TideCaller spawn error jobId=${jobId}: ${err.message}`);
  });

  return job;
}

/** Inicia processo detached (fire-and-forget). */
function spawnDetached(cmd, args, cwd, opts = {}) {
  return new Promise((resolve, reject) => {
    logger.debug("SERVER", `spawn: ${cmd} ${args.join(" ")}`, { cwd });
    const proc = spawn(cmd, args, { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"], ...opts });
    proc.unref();
    // Pipe output to logger so it appears in log file
    if (proc.stdout) {
      let buf = "";
      proc.stdout.on("data", chunk => {
        buf += chunk.toString();
        const lines = buf.split("\n");
        buf = lines.pop();
        lines.forEach(l => { if (l.trim()) logger.info("TRANSPORTER", l.trim()); });
      });
      proc.stdout.on("end", () => { if (buf.trim()) logger.info("TRANSPORTER", buf.trim()); });
    }
    if (proc.stderr) {
      let ebuf = "";
      proc.stderr.on("data", chunk => {
        ebuf += chunk.toString();
        const lines = ebuf.split("\n");
        ebuf = lines.pop();
        lines.forEach(l => { if (l.trim()) logger.warn("TRANSPORTER", l.trim()); });
      });
      proc.stderr.on("end", () => { if (ebuf.trim()) logger.warn("TRANSPORTER", ebuf.trim()); });
    }
    proc.on("error", reject);
    resolve({ status: "started", pid: proc.pid });
  });
}

/**
 * Estado atual da fila unificada (torrent + tidal + transporter).
 * Exportado porque o canal do Hermes escreve o mesmo conteúdo em status.md —
 * a rota /tools/queue e o status.md não podem divergir.
 */
export function queueSnapshot() {
  const items = [];
  try {
    const torrents = _dmInstance ? _dmInstance.getActiveTorrents() : [];
    for (const t of torrents) {
      items.push({
        source: "torrent", id: t.infoHash, title: t.name, type: t.type,
        status: t.status, pct: Math.round(t.progress ?? 0),
        speed: t.downloadSpeed, peers: t.peers, startedAt: t.startTime,
      });
    }
  } catch { /* DM não iniciado — segue sem torrents */ }
  for (const j of _tidalJobs.values()) {
    const done = j.albums.filter(a => a.status === "done").length;
    const total = j.albums.length || 1;
    const unit = j.kind === "track" ? "faixas" : "álbuns";
    items.push({
      source: "tidal", id: j.jobId, kind: j.kind ?? "album",
      title: j.artistName ? `TideCaller — ${j.artistName}` : `TideCaller — ${unit}`,
      status: j.status, pct: Math.round((done / total) * 100),
      stage: `${done}/${total} ${unit}`, startedAt: j.startedAt,
      albums: j.albums, lastError: j.lastError,
    });
  }
  for (const r of _transporterRuns.values()) {
    items.push({
      source: "transporter", id: r.id, title: r.title,
      status: r.status, startedAt: r.startedAt, auto: r.auto, exitCode: r.exitCode,
    });
  }
  return {
    items,
    history: _readJsonSafe(_QUEUE_HISTORY_FILE, []).slice(0, 30),
    autoTransporter: _autoTransporter,
    updatedAt: Date.now(),
  };
}

const SEARCH_TIMEOUT_MS = 60_000;

/** Wraps a search promise with a timeout to prevent the route hanging forever. */
function withSearchTimeout(promise, label = "") {
  const startedAt = Date.now();
  return Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => {
        const elapsed = Date.now() - startedAt;
        reject(new Error(
          `Tempo esgotado (${elapsed}ms, limite ${SEARCH_TIMEOUT_MS}ms) na busca "${label}". ` +
          `Verifique nos logs [STORMBRINGER] se apareceu "Jackett buscando" (chamada real ao Jackett, provavelmente indexer lento) ` +
          `ou "Jackett NÃO disponível" (caiu no scraper público por falta de API key).`
        ));
      }, SEARCH_TIMEOUT_MS)
    ),
  ]);
}

/**
 * Fábrica comum para as 3 rotas de busca de torrent do Stormbringer
 * (music / movie / series) — comportamento externo idêntico ao das rotas originais.
 * config:
 *   path       — caminho público da rota
 *   logLabel   — prefixo usado nos logs ("Stormbringer search movie", etc.)
 *   errorLabel — sufixo usado no log de erro ("movie search error", etc.)
 *   validate(body, res) — retorna false (após responder 400) se o body for inválido
 *   search(ts, body)    — Promise com os resultados brutos
 *   label(body)         — label da busca para o timeout/logs
 *   logDetail?(body)    — detalhe da linha de log inicial (default: label(body))
 *   onResults?(results, body) — hook opcional pós-busca (ex: log de resumo da busca musical)
 */
function registerTorrentSearch(router, { path, logLabel, errorLabel, validate, search, label, logDetail, onResults }) {
  router.post(path, async (req, res) => {
    if (!validate(req.body || {}, res)) return;
    try {
      const body = req.body || {};
      logger.info("SERVER", `${logLabel}: ${logDetail ? logDetail(body) : label(body)}`);
      const ts = await getTorrentSearch();
      const results = await withSearchTimeout(search(ts, body), label(body));
      if (onResults) onResults(results, body);
      const limit = Math.min(parseInt(req.body?.limit) || 100, 200);
      res.json(
        results.slice(0, limit).map((r) => ({
          title:    r.title    || "",
          size:     r.size     || "–",
          seeds:    typeof r.seeds === "number" ? r.seeds : 0,
          peers:    typeof r.peers === "number" ? r.peers : 0,
          provider: r.provider || "–",
          magnet:   r.magnet   || null,
          link:     r.link     || null,
        }))
      );
    } catch (err) {
      const detail = err.response?.data ?? err.cause ?? err.message ?? String(err);
      logger.error("SERVER", `Stormbringer ${errorLabel}: ${JSON.stringify(detail)}`);
      res.status(500).json({ error: typeof detail === 'string' ? detail : JSON.stringify(detail) });
    }
  });
}

export function toolsRouter(router, { hermesInbox } = {}) {
  // Conclui o pedido do Hermes quando o download que ele originou termina —
  // é o que faz a linha sair do requests.md sozinha.
  _resolveHermes = (hermesId, detail, source) => {
    if (!hermesId || !hermesInbox) return;
    try {
      hermesInbox.resolve(hermesId, { status: "done", detail, source });
    } catch (err) {
      logger.warn("HERMES", `Falha ao concluir pedido ${hermesId}: ${err.message}`);
    }
  };

  // ── POST /api/tools/stormbringer/search ──────────────────────────────────
  registerTorrentSearch(router, {
    path: "/tools/stormbringer/search",
    logLabel: "Stormbringer busca música",
    errorLabel: "search error",
    validate: (body, res) => {
      if (!body.artist?.trim()) {
        res.status(400).json({ error: "'artist' é obrigatório" });
        return false;
      }
      return true;
    },
    label: (body) => `music: ${body.artist}`,
    logDetail: (body) => `artista="${body.artist}" álbum="${body.album || "(qualquer)"}"`,
    search: (ts, body) =>
      ts.searchMusic(body.artist.trim(), body.album?.trim() || null),
    onResults: (results, body) => {
      if (results.length) {
        const best = results[0];
        logger.info('SERVER', `Stormbringer → ${results.length} resultado(s); melhor: "${best.title}" (${best.seeds} seeds, ${best.provider})`);
      } else {
        logger.warn('SERVER', `Stormbringer → 0 resultados para "${body.artist}${body.album ? " " + body.album : ""}". Ou nenhum indexer do Jackett tem esse álbum, ou os indexers estão com erro — confira as linhas [STORMBRINGER] "Jackett retornou N resultados (M indexers)" acima.`);
      }
    },
  });

  // ── POST /api/tools/stormbringer/search/movie ────────────────────────────
  // Body: { title, year? }
  registerTorrentSearch(router, {
    path: "/tools/stormbringer/search/movie",
    logLabel: "Stormbringer search movie",
    errorLabel: "movie search error",
    validate: (body, res) => {
      if (!body.title?.trim()) {
        res.status(400).json({ error: "'title' é obrigatório" });
        return false;
      }
      return true;
    },
    label: (body) => `movie: ${body.title}`,
    logDetail: (body) => `"${body.title}" ${body.year || ""}`,
    search: (ts, body) =>
      ts.searchMovies(body.title.trim(), body.year ? parseInt(body.year) : null),
  });

  // ── POST /api/tools/stormbringer/search/series ───────────────────────────
  // Body: { title, season?, episode? }
  registerTorrentSearch(router, {
    path: "/tools/stormbringer/search/series",
    logLabel: "Stormbringer search series",
    errorLabel: "series search error",
    validate: (body, res) => {
      if (!body.title?.trim()) {
        res.status(400).json({ error: "'title' é obrigatório" });
        return false;
      }
      return true;
    },
    label: (body) => {
      const s = body.season ? parseInt(body.season) : null;
      const e = body.episode ? parseInt(body.episode) : null;
      return `series: ${body.title} S${s ?? '?'}E${e ?? '?'}`;
    },
    search: (ts, body) =>
      ts.searchSeries(
        body.title.trim(),
        body.season ? parseInt(body.season) : null,
        body.episode ? parseInt(body.episode) : null
      ),
  });

  // ── GET /api/tools/stormbringer/feeds ────────────────────────────────────
  router.get("/tools/stormbringer/feeds", (_req, res) => {
    try {
      const config = loadStormbringerConfig();
      res.json(config.music?.feeds || []);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── GET /api/tools/stormbringer/feeds/browse ──────────────────────────────
  router.get("/tools/stormbringer/feeds/browse", async (_req, res) => {
    try {
      const MusicFeedTracker = await getMusicFeedTracker();
      const tracker = new MusicFeedTracker(loadStormbringerConfig());
      const items = await tracker.browseFeeds(30);
      res.json(items);
    } catch (err) {
      logger.error("SERVER", `Stormbringer browse error: ${err.message}`);
      res.status(500).json({ error: err.message });
    }
  });

  // ── GET /api/tools/stormbringer/feeds/check ───────────────────────────────
  router.get("/tools/stormbringer/feeds/check", async (_req, res) => {
    try {
      const MusicFeedTracker = await getMusicFeedTracker();
      const tracker = new MusicFeedTracker(loadStormbringerConfig());
      const releases = await tracker.checkForNewReleases();
      res.json(releases);
    } catch (err) {
      logger.error("SERVER", `Stormbringer check error: ${err.message}`);
      res.status(500).json({ error: err.message });
    }
  });

  // ── GET /api/tools/stormbringer/tracked ───────────────────────────────────
  router.get("/tools/stormbringer/tracked", async (_req, res) => {
    try {
      const MusicFeedTracker = await getMusicFeedTracker();
      const tracker = new MusicFeedTracker(loadStormbringerConfig());
      res.json(tracker.listArtists());
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── POST /api/tools/stormbringer/tracked ──────────────────────────────────
  // Body: { name, genre? }
  router.post("/tools/stormbringer/tracked", async (req, res) => {
    const { name, genre } = req.body || {};
    if (!name?.trim()) return res.status(400).json({ error: "'name' é obrigatório" });
    try {
      const MusicFeedTracker = await getMusicFeedTracker();
      const tracker = new MusicFeedTracker(loadStormbringerConfig());
      tracker.addArtist(name.trim(), genre?.trim() || null);
      res.json({ ok: true, artists: tracker.listArtists() });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── POST /api/tools/stormbringer/download ─────────────────────────────────
  // Body: { magnet, artist?, album? }  — baixa torrent de MÚSICA
  router.post("/tools/stormbringer/download", async (req, res) => {
    const { magnet, artist, album, hermesId = null } = req.body || {};
    if (!magnet?.trim()) return res.status(400).json({ error: "'magnet' é obrigatório" });
    logger.info("SERVER", `Stormbringer download recebido — tipo=${typeof magnet} valor=${String(magnet).slice(0, 120)}`);
    try {
      const torrentId = await resolveTorrentId(magnet.trim());
      const dm = await getDmInstance();
      dm.addTorrent(torrentId, "music", {
        artist: artist?.trim() || "Unknown",
        album:  album?.trim()  || "Unknown",
        hermesId,
      }).catch(err => logger.error("SERVER", `Stormbringer DL error: ${err.message}`));
      res.json({ ok: true, status: "downloading", magnet: magnet.trim() });
    } catch (err) {
      const cause = err.cause ?? err;
      const detail = cause?.code ?? cause?.message ?? String(cause);
      logger.error("SERVER", `Stormbringer download error: ${detail} | magnet_start=${String(magnet).slice(0,80)}`);
      res.status(500).json({ error: detail });
    }
  });

  // ── POST /api/tools/stormbringer/download/media ───────────────────────────
  // Body: { magnet, type: "movie"|"series", title? }
  router.post("/tools/stormbringer/download/media", async (req, res) => {
    const { magnet, type, title, hermesId = null } = req.body || {};
    if (!magnet?.trim()) return res.status(400).json({ error: "'magnet' é obrigatório" });
    if (!type || !['movie','series'].includes(type)) return res.status(400).json({ error: "'type' deve ser 'movie' ou 'series'" });
    try {
      // O valor cru vai no log igual ao /download: quando o indexer devolve um
      // magnet sem xt=urn:btih: utilizável, é a única forma de saber qual foi.
      logger.info("SERVER", `Stormbringer download media: type=${type} title="${title || ""}" tipo=${typeof magnet} valor=${String(magnet).slice(0, 200)}`);
      const torrentId = await resolveTorrentId(magnet.trim());
      const dm = await getDmInstance();
      dm.addTorrent(torrentId, type, {
        title: title?.trim() || "Unknown",
        hermesId,
      }).catch(err => logger.error("SERVER", `Stormbringer media DL error: ${err.message}`));
      res.json({ ok: true, status: "downloading", type, magnet: magnet.trim() });
    } catch (err) {
      logger.error("SERVER", `Stormbringer media download error: ${err.message} | magnet_start=${String(magnet).slice(0, 120)}`);
      res.status(500).json({ error: err.message });
    }
  });

  // ── POST /api/tools/stormbringer/batch/download ──────────────────────────
  // Disparo direto em lote (sem aprovação no card) — o Hermes analisa os
  // resultados torrent a torrent e manda só os que escolheu.
  // Body: { label, type: "music"|"movie"|"series", hermesId?,
  //         items: [{ title, magnet | link, label? }, ...] }
  // Retorna 202 com jobId; acompanhar em GET /tools/stormbringer/batch/:jobId
  router.post("/tools/stormbringer/batch/download", async (req, res) => {
    const { label, type, items, hermesId = null } = req.body || {};
    try {
      // Instancia cedo para validar ids/magnets inválidos antes do 202
      const batch = await getTorrentBatch();
      const job = batch.createJob({ label, type, items, hermesId });
      logger.info("SERVER", `Stormbringer batch aceito: "${job.label}" — ${job.items.length} item(ns), type=${type}${hermesId ? `, hermesId=${hermesId}` : ""}`);
      res.status(202).json({ jobId: job.jobId, items: job.items.length, status: job.status });
    } catch (err) {
      logger.error("SERVER", `Stormbringer batch error: ${err.message}`);
      res.status(400).json({ error: err.message });
    }
  });

  // ── GET /api/tools/stormbringer/batch — lista todos os jobs em lote ──────
  router.get("/tools/stormbringer/batch", async (_req, res) => {
    const batch = await getTorrentBatch();
    res.json({ jobs: batch.listJobs() });
  });

  // ── GET /api/tools/stormbringer/batch/:jobId — estado + progresso ao vivo ─
  router.get("/tools/stormbringer/batch/:jobId", async (req, res) => {
    const batch = await getTorrentBatch();
    const job = batch.getJob(req.params.jobId);
    if (!job) return res.status(404).json({ error: "Job não encontrado" });
    res.json(job);
  });

  // ── POST /api/tools/stormbringer/batch/:jobId/cancel ─────────────────────
  router.post("/tools/stormbringer/batch/:jobId/cancel", async (req, res) => {
    const batch = await getTorrentBatch();
    const result = batch.cancelJob(req.params.jobId);
    if (!result) return res.status(404).json({ error: "Job não encontrado" });
    if (!result.ok) return res.status(409).json({ error: result.reason });
    res.json({ ok: true });
  });

  // ── POST /api/tools/stormbringer/batch/:jobId/retry ──────────────────────
  router.post("/tools/stormbringer/batch/:jobId/retry", async (req, res) => {
    const batch = await getTorrentBatch();
    const result = batch.retryJob(req.params.jobId);
    if (!result) return res.status(404).json({ error: "Job não encontrado" });
    if (!result.ok) return res.status(409).json({ error: result.reason });
    res.json({ ok: true, retried: result.retried });
  });

  // ── DELETE /api/tools/stormbringer/download/:infoHash ────────────────────
  // Query: ?deleteFiles=true  — também apaga os arquivos baixados do disco
  router.delete("/tools/stormbringer/download/:infoHash", async (req, res) => {
    const { infoHash } = req.params;
    const deleteFiles = req.query.deleteFiles === 'true';
    if (!infoHash?.trim()) return res.status(400).json({ error: "'infoHash' é obrigatório" });
    try {
      const dm = await getDmInstance();
      dm.removeTorrent(infoHash.trim(), deleteFiles);
      logger.info("SERVER", `Stormbringer remove: ${infoHash} (deleteFiles=${deleteFiles})`);
      res.json({ ok: true, deleteFiles });
    } catch (err) {
      logger.error("SERVER", `Stormbringer remove error: ${err.message}`);
      res.status(500).json({ error: err.message });
    }
  });

  // ── GET /api/tools/tidecaller/token/check ─────────────────────────────────
  router.get("/tools/tidecaller/token/check", (_req, res) => {
    const proc = spawn("bash", ["scripts/refresh_token.sh", "--check"], { cwd: TIDECALLER_DIR });
    let output = "";
    proc.stdout.on("data", d => { output += d.toString(); });
    proc.stderr.on("data", d => { output += d.toString(); });
    proc.on("close", code => {
      res.json({ valid: code === 0, message: output.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "").trim() });
    });
    proc.on("error", err => res.status(500).json({ error: err.message }));
  });

  // ── POST /api/tools/tidecaller/token/start-oauth ──────────────────────────
  // Body: { force?: boolean }  →  inicia fluxo OAuth; retorna { sessionId, url, userCode }
  //   ou  { sessionId, status: "done" }  quando o auto-refresh não precisa de interação
  router.post("/tools/tidecaller/token/start-oauth", (req, res) => {
    const { force = false } = req.body || {};
    const sessionId = randomUUID();
    // --json: Python emite JSON lines em vez de texto/OSC8
    const args = ["scripts/refresh_token.sh", "--json"];
    if (force) args.push("--force");

    const proc = spawn("bash", args, { cwd: TIDECALLER_DIR });
    const session = { proc, status: "pending", url: null, userCode: null, output: "" };
    _oauthSessions.set(sessionId, session);

    let responded = false;
    const respond = (data) => { if (!responded) { responded = true; res.json(data); } };

    let lineBuf = "";
    proc.stdout.on("data", chunk => {
      lineBuf += chunk.toString();
      const lines = lineBuf.split("\n");
      lineBuf = lines.pop(); // guarda linha incompleta para o próximo chunk
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        session.output += trimmed + "\n";
        try {
          const msg = JSON.parse(trimmed);
          if (msg.type === "oauth_url") {
            session.url      = msg.url;
            session.userCode = msg.user_code;
            respond({ sessionId, url: msg.url, userCode: msg.user_code });
          } else if (msg.type === "done") {
            session.status = "done";
            respond({ sessionId, url: session.url, userCode: session.userCode, status: "done" });
          } else if (msg.type === "error") {
            session.status = "error";
            respond({ sessionId, error: msg.message, status: "error" });
          }
        } catch {} // linhas não-JSON (banner shell, debug) são ignoradas silenciosamente
      }
    });

    proc.stderr.on("data", chunk => { session.output += chunk.toString(); });

    proc.on("close", code => {
      session.status = code === 0 ? "done" : "error";
      // Auto-refresh sem OAuth: processo terminou sem emitir oauth_url
      respond({ sessionId, url: session.url, userCode: session.userCode, status: session.status });
      setTimeout(() => _oauthSessions.delete(sessionId), 5 * 60 * 1000);
    });

    proc.on("error", err => {
      session.status = "error";
      respond({ error: err.message });
    });

    // Timeout de segurança: responde após 30s caso Python não emita JSON esperado
    setTimeout(() => respond({ sessionId, url: session.url, userCode: session.userCode, status: "timeout" }), 30000);
  });

  // ── GET /api/tools/tidecaller/token/status/:sessionId ────────────────────
  router.get("/tools/tidecaller/token/status/:sessionId", (req, res) => {
    const session = _oauthSessions.get(req.params.sessionId);
    if (!session) return res.status(404).json({ error: "Sessão não encontrada ou expirada" });
    const clean = session.output.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "").replace(/\x1b\][^\x1b]*\x1b\\/g, "");
    res.json({ status: session.status, message: clean.slice(-400).trim() });
  });

  // ── GET /api/tools/stormbringer/downloads ────────────────────────────────
  router.get("/tools/stormbringer/downloads", async (_req, res) => {
    try {
      // Se o DM já estiver iniciado, retorna dados em memória (tempo real)
      if (_dmInstance) {
        const torrents = _dmInstance.getActiveTorrents().map(t => ({
          infoHash:      t.infoHash,
          name:          t.name,
          type:          t.type,
          status:        t.status,
          progress:      t.progress,
          downloaded:    t.downloaded,
          total:         t.total,
          downloadSpeed: t.downloadSpeed,
          uploadSpeed:   t.uploadSpeed,
          peers:         t.peers,
          startTime:     t.startTime,
        }));
        return res.json({ torrents, lastUpdate: Date.now() });
      }
      // Fallback: lê do arquivo de estado (DM ainda não iniciado)
      if (!existsSync(SB_STATE_FILE)) return res.json({ torrents: [], lastUpdate: null });
      const raw = JSON.parse(readFileSync(SB_STATE_FILE, "utf8"));
      res.json(raw);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── GET /api/tools/tidecaller/downloads ────────────────────────────────
  router.get("/tools/tidecaller/downloads", (_req, res) => {
    const jobs = Array.from(_tidalJobs.values());
    res.json(jobs);
  });

  // ── GET /api/tools/tidecaller/artist/search?q=QUERY ───────────────────────
  router.get("/tools/tidecaller/artist/search", async (req, res) => {
    const q = (req.query.q || "").trim();
    if (!q) return res.status(400).json({ error: "'q' é obrigatório" });
    logger.info("TIDAL", `Buscando artista: "${q}"`);
    try {
      const artists = await tidalQuery(["search-artists", q]);
      const list = Array.isArray(artists) ? artists : [];
      if (list.length) logger.info("TIDAL", `"${q}" → ${list.length} artista(s)`);
      else logger.warn("TIDAL", `"${q}" → nenhum artista no Tidal`);
      res.json(list);
    } catch (err) {
      logger.error("TIDAL", `Busca de artista "${q}" FALHOU: ${err.message}`);
      res.status(500).json({ error: err.message });
    }
  });

  // ── GET /api/tools/tidecaller/track/search?q=QUERY ───────────────────────
  // Usado quando um pedido pede uma música só e não veio com link do Tidal.
  router.get("/tools/tidecaller/track/search", async (req, res) => {
    const q = (req.query.q || "").trim();
    if (!q) return res.status(400).json({ error: "'q' é obrigatório" });
    logger.info("TIDAL", `Buscando faixa: "${q}"`);
    try {
      const tracks = await tidalQuery(["search-tracks", q]);
      const list = Array.isArray(tracks) ? tracks : [];
      if (list.length) {
        logger.info("TIDAL", `"${q}" → ${list.length} faixa(s); 1ª: "${list[0].name}" de ${list[0].artist ?? "?"}`);
      } else {
        logger.warn("TIDAL", `"${q}" → nenhuma faixa. Busca funcionou, o Tidal é que não tem esse título — tente só "artista nome da música", sem álbum/ano, ou marque #torrent no pedido.`);
      }
      res.json(list);
    } catch (err) {
      logger.error("TIDAL", `Busca de faixa "${q}" FALHOU: ${err.message}`);
      res.status(500).json({ error: err.message });
    }
  });

  // ── GET /api/tools/tidecaller/artist/:id/albums ──────────────────────────
  router.get("/tools/tidecaller/artist/:id/albums", async (req, res) => {
    try {
      const albums = await tidalQuery(["list-albums", req.params.id]);
      res.json(Array.isArray(albums) ? albums : []);
    } catch (err) {
      logger.error("SERVER", `TideCaller list albums error: ${err.message}`);
      res.status(500).json({ error: err.message });
    }
  });

  // ── POST /api/tools/tidecaller/artist/download-albums ────────────────────
  // Body: { albums: [{id, name}], artistName? }
  router.post("/tools/tidecaller/artist/download-albums", async (req, res) => {
    const { albums, artistName, hermesId = null } = req.body || {};
    if (!Array.isArray(albums) || !albums.length) {
      return res.status(400).json({ error: "'albums' deve ser array não vazio" });
    }
    const ids = albums.map(a => String(a.id || a));
    const albumMeta = Object.fromEntries(albums.map(a => [String(a.id || a), a.name || a.id]));

    const job = startTidalJob(ids, albumMeta, artistName, "album", hermesId);
    res.json({ ok: true, jobId: job.jobId, status: "running", count: ids.length, albumIds: ids });
  });

  // ── POST /api/tools/tidecaller/download-url ──────────────────────────────
  // Body: { url }  — baixa um ÁLBUM ou uma FAIXA a partir de um link do Tidal.
  // A faixa avulsa cai na mesma estrutura de pastas de um álbum (ver
  // _patch_config_singles_folder no tidal_query.py) — sem isso o Transporter,
  // que só varre diretórios, nunca moveria o arquivo solto para a biblioteca.
  const tidalDownloadByUrl = async (req, res) => {
    const { url, hermesId = null } = req.body || {};
    if (!url?.trim()) return res.status(400).json({ error: "'url' é obrigatório" });

    // Faixa primeiro: .../album/ID/track/ID casa com os dois parsers e o que
    // o usuário colou nesse caso é a faixa.
    const trackId = parseTidalTrackId(url);
    const albumId = trackId ? null : parseTidalAlbumId(url);
    if (!trackId && !albumId) {
      return res.status(400).json({
        error: "Link inválido — informe um link de álbum ou de faixa do Tidal "
             + "(ex.: https://tidal.com/browse/album/12345678 ou https://tidal.com/browse/track/12345678)",
      });
    }

    const kind = trackId ? "track" : "album";
    const id   = trackId ?? albumId;

    // Metadados são best-effort: o download roda pelo mesmo caminho do fluxo por
    // artista, então uma falha aqui só custa o nome bonito.
    let name = trackId ? `Faixa ${id}` : `Álbum ${id}`;
    let artistName = null;
    try {
      const info = await tidalQuery([trackId ? "track-info" : "album-info", id]);
      if (info?.name)   name       = info.name;
      if (info?.artist) artistName = info.artist;
    } catch (err) {
      logger.warn("SERVER", `TideCaller ${kind}-info falhou para ${id}: ${err.message}`);
    }

    const job = startTidalJob([id], { [id]: name }, artistName, kind, hermesId);
    logger.info("SERVER", `TideCaller download por link — ${kind}=${id} "${name}"`);
    res.json({ ok: true, jobId: job.jobId, status: "running", kind, id, albumId, trackId, name, artistName });
  };

  router.post("/tools/tidecaller/download-url", tidalDownloadByUrl);
  // Alias legado — a rota antiga só aceitava álbum; agora aceita os dois.
  router.post("/tools/tidecaller/album/download-url", tidalDownloadByUrl);

  // ── POST /api/tools/tidecaller/download ──────────────────────────────────
  // Body: { url? } OU { artist, album?, quality? }
  router.post("/tools/tidecaller/download", async (req, res) => {
    const { url, artist, album, quality = "3" } = req.body || {};
    if (!url?.trim() && !artist?.trim()) {
      return res.status(400).json({ error: "'url' ou 'artist' é obrigatório" });
    }

    try {
      let args, label;
      if (url?.trim()) {
        args  = ["-q", String(quality), "url", url.trim()];
        label = url.trim();
      } else {
        const query = album?.trim() ? `${artist.trim()} ${album.trim()}` : artist.trim();
        args  = ["search", "tidal", album?.trim() ? "album" : "artist", query, "-f"];
        label = query;
      }

      const result = await spawnDetached("bash", ["scripts/rip.sh", ...args], TIDECALLER_DIR);
      logger.info("SERVER", `TideCaller download iniciado: ${label}`);
      res.json({ ...result, message: `Download iniciado: ${label}` });
    } catch (err) {
      logger.error("SERVER", `TideCaller download error: ${err.message}`);
      res.status(500).json({ error: err.message });
    }
  });

  // ── POST /api/tools/transporter/run ──────────────────────────────────────
  // Body: { type: "music" | "movies" | "series" | "all" }
  router.post("/tools/transporter/run", async (req, res) => {
    const { type = "music" } = req.body || {};
    try {
      const run = runTransporter(type, { auto: false });
      if (!run) return res.status(409).json({ error: `Transporter (${type}) já está em andamento` });
      res.json({ ok: true, id: run.id, message: `Transporter iniciado — movendo ${type}` });
    } catch (err) {
      logger.error("SERVER", `Transporter error: ${err.message}`);
      res.status(500).json({ error: err.message });
    }
  });

  // ── GET /api/tools/transporter/pending ──────────────────────────────────────
  router.get("/tools/transporter/pending", (_req, res) => {
    const _dl = process.env.DOWNLOADS_DIR || "/downloads";
    const sources = [
      { name: "TideCaller (Tidal)",     type: "music",  icon: "🌊", path: join(_dl, "tidecaller") },
      { name: "Stormbringer (música)",  type: "music",  icon: "⚡", path: join(_dl, "stormbringer", "musicas") },
      { name: "Stormbringer (filmes)",  type: "movies", icon: "🎬", path: join(_dl, "stormbringer", "filmes") },
      { name: "Stormbringer (séries)", type: "tv",     icon: "📺", path: join(_dl, "stormbringer", "series") },
    ];
    const result = sources.map(src => {
      let items = [];
      try {
        if (existsSync(src.path)) {
          items = readdirSync(src.path)
            .filter(n => !n.startsWith('.'))
            .sort();
        }
      } catch {}
      return { name: src.name, type: src.type, icon: src.icon, count: items.length, items };
    });
    res.json(result);
  });

  // ── GET /api/tools/queue — fila unificada (torrent + tidal + transporter) ──
  router.get("/tools/queue", (_req, res) => {
    res.json(queueSnapshot());
  });

  // ── POST /api/tools/settings — toggles da fila (persistido em settings.json) ──
  router.post("/tools/settings", (req, res) => {
    const { autoTransporter } = req.body || {};
    if (typeof autoTransporter === "boolean") {
      _autoTransporter = autoTransporter;
      const s = _readJsonSafe(_SETTINGS_FILE, {});
      s.autoTransporter = _autoTransporter;
      _writeJsonSafe(_SETTINGS_FILE, s);
      logger.info("SERVER", `autoTransporter = ${_autoTransporter}`);
    }
    res.json({ autoTransporter: _autoTransporter });
  });

  // ── POST /api/tools/queue/tidal/:id/cancel — mata o processo do job ────────
  router.post("/tools/queue/tidal/:id/cancel", (req, res) => {
    const job = _tidalJobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: "Job não encontrado" });
    if (job.status !== "running") return res.status(409).json({ error: `Job já finalizado (${job.status})` });
    const proc = _tidalProcs.get(req.params.id);
    if (proc) proc.kill("SIGTERM");
    job.status = "cancelled";
    job.finishedAt = new Date().toISOString();
    _pushQueueHistory({ source: "tidal", id: job.jobId, title: job.artistName || `TideCaller — ${job.kind === "track" ? "faixas" : "álbuns"}`, status: "cancelled", finishedAt: job.finishedAt });
    logger.warn("SERVER", `TideCaller job cancelado jobId=${req.params.id}`);
    res.json({ ok: true });
  });

  // ── POST /api/tools/queue/tidal/:id/retry — re-baixa os álbuns que falharam ─
  router.post("/tools/queue/tidal/:id/retry", (req, res) => {
    const job = _tidalJobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: "Job não encontrado" });
    const failed = job.albums.filter(a => a.status === "error").map(a => a.id);
    if (!failed.length) return res.status(409).json({ error: "Nenhum item com erro para re-tentar" });
    const meta = Object.fromEntries(job.albums.map(a => [a.id, a.name]));
    const newJob = startTidalJob(failed, meta, job.artistName, job.kind ?? "album", job.hermesId);
    res.json({ jobId: newJob.jobId, kind: newJob.kind, albums: failed.length });
  });

  return router;
}
