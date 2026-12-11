import WebTorrent from "webtorrent";
import fs from "fs";
import path from "path";
import { EventEmitter } from "events";
import MetadataEnricher from "./metadataEnricher.js";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

class DownloadManager extends EventEmitter {
  constructor(config) {
    super();
    this.config = config;
    // natUpnp/natPmp desabilitados: em ambiente Docker/servidor o UPnP não está
    // disponível e cada torrent adicionado chamaria ssdp.search() concorrentemente,
    // acumulando listeners na mesma instância Ssdp e disparando MaxListenersExceededWarning.
    this.client = new WebTorrent({
      natUpnp: false,
      natPmp: false,
      dht: {
        bootstrap: [
          "router.bittorrent.com:6881",
          "dht.transmissionbt.com:6881",
          "router.utorrent.com:6881",
        ],
      },
    });
    // Sem handler de 'error' num EventEmitter o Node crasharia com uncaughtException.
    this.client.on("error", (err) => {
      console.error(`[DownloadManager] WebTorrent client error: ${err.message}`);
    });
    // Mesmo para o próprio DownloadManager (extends EventEmitter)
    this.on("error", () => {});
    this._log = (level, msg) => console.log(`[${level.toUpperCase()}] ${msg}`);
    this.activeTorrents = new Map();

    // Anti-seed: torrent concluído NÃO fica semeando pra sempre (satura a
    // internet). Carência curta de seed pós-conclusão; 0 = parar imediatamente.
    this.seedMinutes = Number(config.torrent?.seedMinutes ?? 2);
    this._seedTimers = new Map(); // infoHash → setTimeout pendente
    this.metadataEnricher = new MetadataEnricher(config);
    this.stateFile = config.downloads?.stateFile || path.join(__dirname, "../.download-state.json");

    // Criar diretórios se não existirem
    this.ensureDirectories();

    // Auto-save estado a cada 10 segundos
    this.saveInterval = setInterval(() => this.saveState(), 10000);
  }

  ensureDirectories() {
    const dirs = [this.config.downloads.baseDir, this.config.downloads.movies, this.config.downloads.series, this.config.downloads.music];

    dirs.forEach((dir) => {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
    });
  }

  /**
   * Salva estado atual dos downloads
   */
  saveState() {
    try {
      const state = {
        torrents: Array.from(this.activeTorrents.values()).map((t) => ({
          infoHash: t.infoHash,
          name: t.name,
          type: t.type,
          status: t.status,
          progress: t.progress,
          downloaded: t.downloaded,
          total: t.total,
          downloadSpeed: t.downloadSpeed,
          uploadSpeed: t.uploadSpeed,
          peers: t.peers,
          startTime: t.startTime,
        })),
        lastUpdate: Date.now(),
      };

      fs.writeFileSync(this.stateFile, JSON.stringify(state, null, 2));
    } catch (err) {
      console.error("Erro ao salvar estado:", err.message);
    }
  }

  // Lista de trackers públicos bem conhecidos para augmentar magnets fracos
  static EXTRA_TRACKERS = [
    "udp://tracker.opentrackr.org:1337/announce",
    "udp://open.stealth.si:80/announce",
    "udp://tracker.openbittorrent.com:6969/announce",
    "udp://tracker.torrent.eu.org:451/announce",
    "udp://open.demonii.com:1337/announce",
    "udp://exodus.desync.com:6969/announce",
    "https://tracker.gbitt.info/announce",
  ];

  setLogger(fn) { this._log = fn; }

  /**
   * Caminho absoluto de um arquivo do torrent no disco.
   *
   * torrent.files[].path é RELATIVO a torrent.path (o diretório de download) —
   * usar o valor cru em fs.existsSync/renameSync faz o existsSync dar false e
   * a organização é PULADA em silêncio: o download termina, a pasta
   * Artista/Álbum é criada vazia e as faixas ficam para trás na pasta do
   * torrent.
   */
  absoluteFilePath(torrent, file) {
    return path.resolve(torrent.path, file.path);
  }

  _augmentMagnet(magnet) {
    if (!magnet || !magnet.startsWith("magnet:")) return magnet;
    // Não usar new URL() — searchParams.append() codifica ":" em xt=urn:btih:HASH
    // corrompendo o identificador. Manipulação por string é mais segura.
    const existing = new Set(
      [...magnet.matchAll(/[?&]tr=([^&]+)/g)].map(m => decodeURIComponent(m[1]))
    );
    let result = magnet.endsWith("&") ? magnet : magnet + "&";
    for (const tr of DownloadManager.EXTRA_TRACKERS) {
      if (!existing.has(tr)) result += `tr=${encodeURIComponent(tr)}&`;
    }
    return result;
  }

  // Formas aceitas de infoHash BitTorrent v1: 40 hex ou 32 base32.
  // `xt.1=` NÃO entra de propósito — o magnet-uri não reconhece essa variante e
  // devolve infoHash undefined, que é justamente o caso que quebra tudo abaixo.
  static BTIH_RE = /[?&]xt=urn:btih:([a-f0-9]{40}|[a-z2-7]{32})(?:&|$)/i;
  static INFOHASH_RE = /^([a-f0-9]{40}|[a-z2-7]{32})$/i;

  /**
   * Valida o identificador ANTES de entregá-lo ao WebTorrent.
   *
   * Sem isto, um magnet sem `xt=urn:btih:` válido chega ao Torrent._onTorrentId()
   * do webtorrent, que faz arr2hex(parsedTorrent.infoHash) com infoHash undefined.
   * O TypeError nasce dentro de um método async que ninguém aguarda: vira
   * unhandled rejection, a promise de addTorrent() NUNCA settla, o .catch() do
   * chamador nunca dispara e o download só "morre" no hardTimer de 5 min — o
   * usuário vê "Download iniciado" e nada acontece.
   *
   * (parse-torrent >= 11.0.17 lança "Invalid torrent identifier" antes disso, mas
   * a imagem instala sem lockfile, então a versão não é garantida — a validação
   * precisa ser nossa.)
   *
   * Lança de forma SÍNCRONA, fora da Promise, para que o try/catch do chamador
   * pegue o erro antes de responder "ok" ao usuário.
   */
  static assertValidTorrentId(torrentId) {
    if (ArrayBuffer.isView(torrentId)) {
      // Todo .torrent bencodado começa com um dicionário — o byte 'd' (0x64).
      if (torrentId.length === 0 || torrentId[0] !== 0x64) {
        const head = Buffer.from(
          torrentId.buffer, torrentId.byteOffset, Math.min(60, torrentId.length)
        ).toString("utf8");
        throw new Error(
          `Conteúdo baixado não é um .torrent (esperado bencode, veio ${JSON.stringify(head)}) ` +
          `— provável página de erro/HTML do indexer`
        );
      }
      return torrentId;
    }
    if (typeof torrentId !== "string" || !torrentId.trim()) {
      throw new Error(
        `Torrent id inválido: esperado magnet, infoHash, URL ou Buffer de .torrent ` +
        `— recebido ${torrentId === null ? "null" : typeof torrentId}`
      );
    }
    const id = torrentId.trim();
    if (id.startsWith("magnet:")) {
      if (!DownloadManager.BTIH_RE.test(id)) {
        throw new Error(`Magnet sem xt=urn:btih: válido (40 hex ou 32 base32) — "${id.slice(0, 120)}"`);
      }
      return id;
    }
    if (DownloadManager.INFOHASH_RE.test(id)) return id;
    if (id.startsWith("http://") || id.startsWith("https://")) return id;
    throw new Error(`Torrent id não reconhecido — "${id.slice(0, 120)}"`);
  }

  /**
   * Adiciona um torrent para download
   */
  addTorrent(torrentId, type, metadata = {}) {
    // Síncrono de propósito: ver assertValidTorrentId().
    const validId = DownloadManager.assertValidTorrentId(torrentId);

    return new Promise((resolve, reject) => {
      const downloadPath = this.getDownloadPath(type);

      // Se for magnet, augmenta com trackers públicos
      const resolvedId = (typeof validId === "string" && validId.startsWith("magnet:"))
        ? this._augmentMagnet(validId)
        : validId;

      const torrent = this.client.add(resolvedId, {
        path: downloadPath,
      });

      const torrentInfo = {
        infoHash: null,
        name: null,
        type,
        metadata,
        status: "downloading",
        progress: 0,
        downloaded: 0,
        total: 0,
        downloadSpeed: 0,
        uploadSpeed: 0,
        peers: 0,
        ratio: 0,
        startTime: Date.now(),
        torrent,
      };

      torrent.on("infoHash", () => {
        torrentInfo.infoHash = torrent.infoHash;
        this.activeTorrents.set(torrent.infoHash, torrentInfo);
        this._log("info", `Torrent adicionado — infoHash=${torrent.infoHash} aguardando metadados/peers...`);
        this.emit("added", torrentInfo);
        this.saveState();
      });

      torrent.on("metadata", () => {
        torrentInfo.name = torrent.name;
        torrentInfo.total = torrent.length;
        torrentInfo.status = "downloading";
        this._log("info", `Metadados recebidos: "${torrent.name}" (${this.formatBytes(torrent.length)})`);
        this.saveState();
        // A promise resolve nos METADADOS, não no 'done' — o download continua
        // assincronamente e o fim real é sinalizado pelo evento "completed"
        // deste EventEmitter (ver torrent.on("done") abaixo). Chamadores que
        // precisam esperar a conclusão devem escutar "completed".
        resolve(torrentInfo);
      });

      // Log periódico de progresso (a cada 10% ou 30s)
      let _lastLogPct = -1;
      let _lastLogTime = 0;
      torrent.on("download", () => {
        torrentInfo.progress = Math.round(torrent.progress * 100 * 100) / 100;
        torrentInfo.downloaded = torrent.downloaded;
        torrentInfo.downloadSpeed = torrent.downloadSpeed;
        torrentInfo.uploadSpeed = torrent.uploadSpeed;
        torrentInfo.peers = torrent.numPeers;
        torrentInfo.ratio = torrent.uploaded / torrent.downloaded || 0;

        const pct = Math.floor(torrentInfo.progress);
        const now = Date.now();
        if (pct >= _lastLogPct + 10 || now - _lastLogTime > 30_000) {
          _lastLogPct = pct;
          _lastLogTime = now;
          this._log("info", `Download ${pct}% — ${this.formatBytes(torrentInfo.downloadSpeed)}/s — peers=${torrentInfo.peers} — "${torrentInfo.name ?? torrentInfo.infoHash}"`);
        }
        this.emit("progress", torrentInfo);
      });

      torrent.on("wire", () => {
        torrentInfo.peers = torrent.numPeers;
        if (torrent.numPeers === 1) {
          this._log("info", `Primeiro peer conectado para "${torrentInfo.name ?? torrentInfo.infoHash}"`);
        }
      });

      // Listener async: qualquer throw aqui vira unhandled rejection e, sem um
      // handler de processo, DERRUBA o servidor inteiro. O torrent já está no
      // disco a essa altura — falha ao organizar não pode custar o processo.
      torrent.on("done", async () => {
        torrentInfo.status = "completed";
        torrentInfo.progress = 100;
        this._log("info", `Download concluído: "${torrent.name}" → ${downloadPath}`);

        try {
          // Processar metadados e organizar arquivos
          if (this.config.metadata?.enabled) {
            await this.processDownloadedFiles(torrent, type, metadata);
          }

          // Organizar arquivos se for música (sem metadados TMDB)
          if (type === "music" && metadata.artist) {
            this.organizeMusicFiles(torrent, metadata);
          }
        } catch (err) {
          this._log("error", `Falha ao organizar "${torrent.name}": ${err.message} — arquivos ficaram em ${downloadPath}`);
        }

        // Anti-seed: após a organização (arquivos já prontos/idos), aguarda
        // uma carência curta e DESTROI o torrent — sem isso o WebTorrent
        // semeia indefinidamente e satura o upload da internet.
        this._scheduleStopSeeding(torrentInfo);

        try {
          this.saveState();
          this.emit("completed", torrentInfo);
        } catch (err) {
          this._log("error", `Falha no pós-download de "${torrent.name}": ${err.message}`);
        }
      });

      torrent.on("error", (err) => {
        torrentInfo.status = "error";
        console.error(`❌ Erro no download: ${err.message}`);
        this.emit("error", { torrentInfo, error: err });
        reject(err);
      });

      // Aviso se metadados demoram (não cancela — continua esperando peers)
      const warnTimer = setTimeout(() => {
        if (!torrentInfo.name) {
          console.log("\n⏳ Ainda buscando peers para obter metadados do torrent...");
          console.log("   O download continuará automaticamente quando encontrar peers.");
        }
      }, 30000);

      // Timeout definitivo: 5 minutos sem metadados
      const hardTimer = setTimeout(() => {
        if (!torrentInfo.name) {
          clearTimeout(warnTimer);
          torrent.destroy();
          reject(new Error("Não foi possível obter metadados do torrent após 5 minutos. Verifique se o torrent tem seeders ativos."));
        }
      }, 300000);

      // Limpar timers quando metadados chegarem
      torrent.on("metadata", () => {
        clearTimeout(warnTimer);
        clearTimeout(hardTimer);
      });
    });
  }

  /**
   * Organiza arquivos de música
   */
  organizeMusicFiles(torrent, metadata) {
    const { artist, album } = metadata;
    const musicBasePath = this.config.downloads.music;

    // Criar estrutura: artista/album/
    const artistPath = path.join(musicBasePath, this.sanitizeFilename(artist));
    const albumPath = album ? path.join(artistPath, this.sanitizeFilename(album)) : artistPath;

    if (!fs.existsSync(albumPath)) {
      fs.mkdirSync(albumPath, { recursive: true });
    }

    // Mover arquivos
    torrent.files.forEach((file) => {
      const oldPath = this.absoluteFilePath(torrent, file);
      const fileName = path.basename(oldPath);
      const newPath = path.join(albumPath, fileName);

      try {
        if (fs.existsSync(oldPath)) {
          fs.renameSync(oldPath, newPath);
          console.log(`📂 Movido: ${fileName} -> ${albumPath}`);
        }
      } catch (err) {
        console.error(`Erro ao mover arquivo ${fileName}:`, err.message);
      }
    });
  }

  /**
   * Obtém o caminho de download baseado no tipo
   */
  getDownloadPath(type) {
    switch (type) {
      case "movie":
        return this.config.downloads.movies;
      case "series":
        return this.config.downloads.series;
      case "music":
        return this.config.downloads.music;
      default:
        return this.config.downloads.baseDir;
    }
  }

  /**
   * Lista torrents ativos
   */
  getActiveTorrents() {
    return Array.from(this.activeTorrents.values());
  }

  /**
   * Obtém informações de um torrent específico
   */
  getTorrentInfo(infoHash) {
    return this.activeTorrents.get(infoHash);
  }

  /**
   * Pausa um torrent
   */
  pauseTorrent(infoHash) {
    const torrentInfo = this.activeTorrents.get(infoHash);
    if (torrentInfo && torrentInfo.torrent) {
      torrentInfo.torrent.pause();
      torrentInfo.status = "paused";
      this.emit("paused", torrentInfo);
    }
  }

  /**
   * Resume um torrent
   */
  resumeTorrent(infoHash) {
    const torrentInfo = this.activeTorrents.get(infoHash);
    if (torrentInfo && torrentInfo.torrent) {
      torrentInfo.torrent.resume();
      torrentInfo.status = "downloading";
      this.emit("resumed", torrentInfo);
    }
  }

  /**
   * Remove um torrent
   */
  removeTorrent(infoHash, deleteFiles = false) {
    // Cancela agendamento anti-seed pendente, se houver
    const pendingTimer = this._seedTimers.get(infoHash);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      this._seedTimers.delete(infoHash);
    }
    const torrentInfo = this.activeTorrents.get(infoHash);
    if (torrentInfo && torrentInfo.torrent) {
      const result = torrentInfo.torrent.destroy({ destroyStore: deleteFiles });
      const cleanup = () => {
        this.activeTorrents.delete(infoHash);
        this.emit("removed", infoHash);
        this._log("info", `Torrent removido: ${torrentInfo.name || infoHash}`);
      };
      const onErr = (err) => {
        this._log("warn", `Erro ao remover torrent ${infoHash}: ${err?.message ?? err}`);
        // Remove da memória mesmo se destroy falhar
        this.activeTorrents.delete(infoHash);
      };
      if (result && typeof result.then === 'function') {
        result.then(cleanup).catch(onErr);
      } else {
        cleanup();
      }
    } else {
      // Não está ativo em memória — remove só do estado salvo
      this.activeTorrents.delete(infoHash);
    }
  }

  /**
   * Formata bytes para formato legível
   */
  formatBytes(bytes, decimals = 2) {
    if (bytes === 0) return "0 Bytes";

    const k = 1024;
    const dm = decimals < 0 ? 0 : decimals;
    const sizes = ["Bytes", "KB", "MB", "GB", "TB"];

    const i = Math.floor(Math.log(bytes) / Math.log(k));

    return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + " " + sizes[i];
  }

  /**
   * Formata velocidade
   */
  formatSpeed(bytesPerSecond) {
    return this.formatBytes(bytesPerSecond) + "/s";
  }

  /**
   * Sanitiza nome de arquivo
   */
  sanitizeFilename(name) {
    return name.replace(/[<>:"/\\|?*]/g, "_").trim();
  }

  /**
   * Processa arquivos baixados: renomeia, baixa posters, cria NFO
   */
  async processDownloadedFiles(torrent, type, metadata) {
    try {
      console.log("\n🎨 Processando metadados...");

      if (type === "movie" && metadata.movieMetadata) {
        await this.processMovieFiles(torrent, metadata.movieMetadata);
      } else if (type === "series" && metadata.seriesMetadata) {
        await this.processSeriesFiles(torrent, metadata);
      }
    } catch (err) {
      console.error("Erro ao processar metadados:", err.message);
    }
  }

  /**
   * Processa arquivos de filme
   */
  async processMovieFiles(torrent, movieMetadata) {
    const downloadPath = this.config.downloads.movies;

    // Criar pasta para o filme
    const movieFolder = path.join(downloadPath, this.metadataEnricher.getMovieFilename(movieMetadata));
    if (!fs.existsSync(movieFolder)) {
      fs.mkdirSync(movieFolder, { recursive: true });
    }

    // Mover e renomear arquivos
    if (this.config.metadata.renameFiles) {
      const videoFile = this.findMainVideoFile(torrent.files);
      if (videoFile) {
        const ext = path.extname(videoFile.name);
        const newName = this.metadataEnricher.getMovieFilename(movieMetadata) + ext;
        const newPath = path.join(movieFolder, newName);
        const srcPath = this.absoluteFilePath(torrent, videoFile);

        try {
          if (fs.existsSync(srcPath)) {
            fs.renameSync(srcPath, newPath);
            console.log(`📝 Renomeado: ${newName}`);
          }
        } catch (err) {
          console.error("Erro ao renomear arquivo:", err.message);
        }
      }

      // Mover arquivos extras (legendas, etc)
      torrent.files.forEach((file) => {
        const srcPath = this.absoluteFilePath(torrent, file);
        if (file !== videoFile && fs.existsSync(srcPath)) {
          const newPath = path.join(movieFolder, path.basename(file.name));
          try {
            fs.renameSync(srcPath, newPath);
          } catch (err) {
            // Ignorar erros em arquivos extras
          }
        }
      });
    }

    // Baixar poster
    if (this.config.metadata.downloadPosters && movieMetadata.posterUrl) {
      await this.metadataEnricher.downloadPoster(movieMetadata.posterUrl, movieFolder);
    }

    // Baixar fanart
    if (this.config.metadata.downloadFanart && movieMetadata.backdropUrl) {
      await this.metadataEnricher.downloadBackdrop(movieMetadata.backdropUrl, movieFolder);
    }

    // Criar NFO
    if (this.config.metadata.createNFO) {
      this.metadataEnricher.saveNFO(movieMetadata, movieFolder, "movie");
    }
  }

  /**
   * Processa arquivos de série/episódio
   */
  async processSeriesFiles(torrent, metadata) {
    const { seriesMetadata, season, episode } = metadata;
    const downloadPath = this.config.downloads.series;

    // Criar pasta para a série
    const seriesFolder = path.join(downloadPath, this.sanitizeFilename(seriesMetadata.name));
    if (!fs.existsSync(seriesFolder)) {
      fs.mkdirSync(seriesFolder, { recursive: true });
    }

    // Criar pasta para a temporada
    const seasonFolder = path.join(seriesFolder, `Season ${String(season).padStart(2, "0")}`);
    if (!fs.existsSync(seasonFolder)) {
      fs.mkdirSync(seasonFolder, { recursive: true });
    }

    // Buscar metadados do episódio se disponível
    let episodeMetadata = null;
    if (seriesMetadata.id) {
      episodeMetadata = await this.metadataEnricher.getEpisodeMetadata(seriesMetadata.id, season, episode);
    }

    // Mover e renomear arquivo
    if (this.config.metadata.renameFiles) {
      const videoFile = this.findMainVideoFile(torrent.files);
      if (videoFile) {
        const ext = path.extname(videoFile.name);
        const episodeName = episodeMetadata?.name || null;
        const newName = this.metadataEnricher.getEpisodeFilename(seriesMetadata, season, episode, episodeName) + ext;
        const newPath = path.join(seasonFolder, newName);
        const srcPath = this.absoluteFilePath(torrent, videoFile);

        try {
          if (fs.existsSync(srcPath)) {
            fs.renameSync(srcPath, newPath);
            console.log(`📝 Renomeado: ${newName}`);
          }
        } catch (err) {
          console.error("Erro ao renomear arquivo:", err.message);
        }
      }

      // Mover arquivos extras (legendas, etc)
      torrent.files.forEach((file) => {
        const srcPath = this.absoluteFilePath(torrent, file);
        if (file !== videoFile && fs.existsSync(srcPath)) {
          const newPath = path.join(seasonFolder, path.basename(file.name));
          try {
            fs.renameSync(srcPath, newPath);
          } catch (err) {
            // Ignorar erros em arquivos extras
          }
        }
      });
    }

    // Baixar poster da série (apenas uma vez)
    const posterPath = path.join(seriesFolder, "poster.jpg");
    if (this.config.metadata.downloadPosters && seriesMetadata.posterUrl && !fs.existsSync(posterPath)) {
      await this.metadataEnricher.downloadPoster(seriesMetadata.posterUrl, seriesFolder);
    }

    // Baixar fanart da série (apenas uma vez)
    const fanartPath = path.join(seriesFolder, "fanart.jpg");
    if (this.config.metadata.downloadFanart && seriesMetadata.backdropUrl && !fs.existsSync(fanartPath)) {
      await this.metadataEnricher.downloadBackdrop(seriesMetadata.backdropUrl, seriesFolder);
    }

    // Criar NFO da série (apenas uma vez)
    const nfoPath = path.join(seriesFolder, "tvshow.nfo");
    if (this.config.metadata.createNFO && !fs.existsSync(nfoPath)) {
      this.metadataEnricher.saveNFO(seriesMetadata, seriesFolder, "tvshow");
    }

    // Criar NFO do episódio
    if (this.config.metadata.createNFO && episodeMetadata) {
      const episodeNFOPath = path.join(seasonFolder, this.metadataEnricher.getEpisodeFilename(seriesMetadata, season, episode) + ".nfo");
      this.metadataEnricher.saveNFO(episodeMetadata, seasonFolder, "episode");
    }
  }

  /**
   * Agenda a parada do seeding de um torrent concluído.
   *
   * Carência de seedMinutes (padrão 2) após a conclusão — dá tempo do
   * auto-Transporter (debounce 30s) mover os arquivos antes de derrubar o
   * torrent. Depois disso destroy({ destroyStore: false }): desconecta todos
   * os peers e para o upload, MAS preserva os arquivos no disco.
   *
   * O evento "completed" já foi emitido antes disso — o agendamento é pós-
   * organização, então nem compete com o Transporter nem depende dele.
   */
  _scheduleStopSeeding(torrentInfo) {
    const infoHash = torrentInfo.infoHash;
    if (!infoHash) return;

    // Cancela agendamento anterior (ex: torrent re-adicionado)
    const prev = this._seedTimers.get(infoHash);
    if (prev) clearTimeout(prev);

    const ms = this.seedMinutes * 60_000;
    if (ms <= 0) {
      this._stopSeedingNow(torrentInfo);
      return;
    }

    this._log("info", `Seed de "${torrentInfo.name ?? infoHash}" será encerrado em ${this.seedMinutes} min (anti-seed)`);
    const timer = setTimeout(() => {
      this._seedTimers.delete(infoHash);
      this._stopSeedingNow(torrentInfo);
    }, ms);
    timer.unref?.();
    this._seedTimers.set(infoHash, timer);
  }

  /**
   * Destrói o torrent concluído (para upload/seed) mantendo os arquivos.
   * Erros não propagam: o download já terminou — pior caso é seguir semeando.
   */
  _stopSeedingNow(torrentInfo) {
    const torrent = torrentInfo?.torrent;
    const label = torrentInfo?.name ?? torrentInfo?.infoHash;
    try {
      if (!torrent || torrent.destroyed) {
        this._log("info", `Seed já encerrado para "${label}"`);
        return;
      }
      torrentInfo.status = "seed-stopped";
      torrent.destroy({ destroyStore: false }, (err) => {
        if (err) {
          this._log("warn", `Falha ao encerrar seed de "${label}": ${err.message}`);
        } else {
          this._log("info", `🌱→🛑 Seed encerrado: "${label}" (arquivos preservados)`);
        }
        this.emit("seed-stopped", torrentInfo);
        this.saveState();
      });
    } catch (err) {
      this._log("warn", `Erro ao encerrar seed de "${label}": ${err.message}`);
    }
  }

  /**
   * Encontra o arquivo de vídeo principal
   */
  findMainVideoFile(files) {
    const videoExtensions = [".mp4", ".mkv", ".avi", ".mov", ".wmv", ".flv", ".webm"];

    const videoFiles = files.filter((file) => {
      const ext = path.extname(file.name).toLowerCase();
      return videoExtensions.includes(ext);
    });

    if (videoFiles.length === 0) return null;

    // Retorna o maior arquivo de vídeo
    return videoFiles.reduce((largest, file) => {
      return file.length > largest.length ? file : largest;
    });
  }

  /**
   * Fecha o cliente e todos os torrents
   */
  destroy() {
    // Limpar intervalo de auto-save
    if (this.saveInterval) {
      clearInterval(this.saveInterval);
    }

    // Cancelar todos os timers anti-seed pendentes
    for (const timer of this._seedTimers.values()) clearTimeout(timer);
    this._seedTimers.clear();

    // Salvar estado final
    this.saveState();

    return new Promise((resolve) => {
      this.client.destroy((err) => {
        if (err) console.error("Erro ao fechar cliente:", err);
        resolve();
      });
    });
  }
}

export default DownloadManager;
