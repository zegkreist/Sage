import { createRequire } from "module";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));

// Carrega o .env da raiz do monorepo (um nível acima de musicsage/)
const { config: dotenvConfig } = await import("dotenv");
dotenvConfig({ path: join(__dirname, "../.env") });

import { logger } from "./src/logger.js";
import { EmbeddingService } from "./src/services/EmbeddingService.js";
import { ClusteringService } from "./src/services/ClusteringService.js";
import { AudioAnalyzerService } from "./src/services/AudioAnalyzerService.js";
import axios from "axios";
import { AllFather } from "@plex-agents/allfather";
import { MusicAnalyzer } from "./src/services/MusicAnalyzer.js";
import { AnalysisCacheService } from "./src/services/AnalysisCacheService.js";
import { RecommendationEngine } from "./src/services/RecommendationEngine.js";
import { PlaylistBuilder } from "./src/services/PlaylistBuilder.js";
import { LastFmService } from "./src/services/LastFmService.js";
import { LyricsService } from "./src/services/LyricsService.js";
import { FavoritesService } from "./src/services/FavoritesService.js";
import { WeeklyDiscoveryService } from "./src/services/WeeklyDiscoveryService.js";
import { HermesInboxService } from "./src/services/HermesInboxService.js";
import { refreshHermesStatus } from "./src/routes/hermes.js";
import { createMediaServer } from "./src/media/index.js";
import { createServer } from "./src/server.js";

const PORT = parseInt(process.env.MUSICSAGE_PORT || "3001", 10);
// PLEX_URL/PLEX_TOKEN continuam valendo — MEDIA_SERVER_* é o nome novo, neutro
const MEDIA_SERVER       = process.env.MEDIA_SERVER || "plex";
const MEDIA_SERVER_URL   = process.env.MEDIA_SERVER_URL   || process.env.PLEX_URL   || "http://localhost:32400";
const MEDIA_SERVER_TOKEN = process.env.MEDIA_SERVER_TOKEN || process.env.PLEX_TOKEN || "";
const OLLAMA_URL = process.env.OLLAMA_URL || "http://localhost:11434";
const MODEL = process.env.OLLAMA_DEFAULT_MODEL || "gemma4-256k:latest";

// ── Rede de segurança do processo ─────────────────────────────────────────
// Sem estes handlers qualquer exceção solta derruba o servidor inteiro com
// exit code 1 e o stack trace vai só para o stderr — nunca chega no arquivo
// de log que o usuário lê, então a falha aparece como "failed to fetch" na UI
// sem nenhuma pista. O caso real: a stack do WebTorrent (DHT/LSD/trackers em
// sockets UDP) emite erros assíncronos fora de qualquer try/catch de rota.
//
// Um download de torrent com problema é uma falha LOCAL: não pode levar junto
// a biblioteca, as playlists e a descoberta semanal. Por isso o processo segue
// de pé e a falha é registrada com stack completo.
process.on("uncaughtException", (err, origin) => {
  logger.error("SERVER", `Exceção não capturada (${origin}) — servidor segue de pé`, err);
});

process.on("unhandledRejection", (reason) => {
  logger.error(
    "SERVER",
    "Promise rejeitada sem catch — servidor segue de pé",
    reason instanceof Error ? reason : new Error(String(reason)),
  );
});

// ── Instancia serviços ────────────────────────────────────────────────────

const allfather = new AllFather({
  ollamaUrl: OLLAMA_URL,
  model: MODEL,
  temperature: 0.5,
  disableReasoning: true,
});

const analysisCache = new AnalysisCacheService();

// Único ponto do app que sabe QUAL servidor de mídia está rodando
const mediaServer = createMediaServer({
  type:  MEDIA_SERVER,
  axios,
  url:   MEDIA_SERVER_URL,
  token: MEDIA_SERVER_TOKEN,
  analysisCache,
});

const libraryScanner = mediaServer.library;
const historyService = mediaServer.history;
const metricsService = mediaServer.metrics;

const lastFmService = new LastFmService({ axios, apiKey: process.env.LASTFM_API_KEY });
const analyzer = new MusicAnalyzer({ allfather, lastFmService });

const favoritesService = new FavoritesService().load();

const recommendationEngine = new RecommendationEngine({
  allfather,
  libraryScanner,
  historyService,
  analyzer,
  lastFmService,
  analysisCache,
  favoritesService,
});

const clusteringService = new ClusteringService();
const audioAnalyzer     = new AudioAnalyzerService({
  plexMediaRoot: process.env.PLEX_MEDIA_PATH || "/home/developer/workspace/plex_server/media",
});
const embeddingService  = new EmbeddingService({
  axios,
  libraryScanner,
  audioAnalyzer,
  ollamaUrl:      OLLAMA_URL,
  embeddingModel: process.env.EMBEDDING_MODEL || "nomic-embed-text",
});

const playlistBuilder = new PlaylistBuilder({ allfather, libraryScanner, embeddingService });
const lyricsService   = new LyricsService({ audioAnalyzer });

const weeklyDiscoveryService = new WeeklyDiscoveryService({
  playlistBuilder,
  analysisCache,
  libraryScanner,
  favoritesService,
  recommendationEngine,
  historyService,
  mediaPlaylists: mediaServer.playlists,
  embeddingService,
  clusteringService,
}).load();

// Canal de controle em markdown para o Hermes (DATA_DIR/hermes/) — ver o
// README.md gerado lá dentro. ensureScaffold() nunca lança: um canal de
// controle indisponível não pode impedir o servidor de subir.
const hermesInbox = new HermesInboxService().ensureScaffold();

// Carrega cache de análises salvas anteriormente — await garante que o cache
// está disponível antes do primeiro request chegar ao servidor
try {
  await analysisCache.load();
} catch (err) {
  logger.warn("ANALYSIS_CACHE", `Falha ao carregar cache: ${err.message}`);
}

// ── Inicializa e faz scan inicial da biblioteca ───────────────────────────

logger.info("SERVER", "🎵 MusicSage — iniciando...");
logger.info("SERVER", `${MEDIA_SERVER}: ${MEDIA_SERVER_URL}`);
logger.info("SERVER", `Ollama: ${OLLAMA_URL} (${MODEL})`);
logger.info("SERVER", `Log: ${logger.logFilePath()}`);

// Scan em background — não bloqueia a subida do servidor
libraryScanner.scan().then((result) => {
  logger.info("LIBRARY", "Biblioteca carregada", { artists: result.artists.length, albums: result.albums.length, tracks: result.tracks.length });
}).catch(() => {
  logger.warn("LIBRARY", "Plex indisponível — biblioteca será carregada sob demanda");
});

// ── Sobe o servidor ───────────────────────────────────────────────────────

const app = createServer({ libraryScanner, historyService, recommendationEngine, playlistBuilder, mediaServer, embeddingService, clusteringService, metricsService, analyzer, audioAnalyzer, analysisCache, lyricsService, favoritesService, weeklyDiscoveryService, hermesInbox, wrappedService: mediaServer.wrapped });

// Agendador da descoberta semanal — só dispara se estiver habilitado nas settings
weeklyDiscoveryService.start();

// status.md para o Hermes: no boot e a cada 2 min. unref() para não segurar
// o processo no shutdown.
const HERMES_STATUS_INTERVAL_MS = 2 * 60 * 1000;
const refreshStatus = () =>
  refreshHermesStatus({ hermesInbox, libraryScanner })
    .catch((err) => logger.warn("HERMES", `Falha ao escrever status.md: ${err.message}`));
refreshStatus();
setInterval(refreshStatus, HERMES_STATUS_INTERVAL_MS).unref();

const server = app.listen(PORT);

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    logger.error("SERVER", `Porta ${PORT} já está em uso`);
    logger.error("SERVER", `Para liberar: node scripts/kill-port.js ${PORT}`);
    logger.error("SERVER", `Ou defina MUSICSAGE_PORT=${PORT + 1} no .env para usar outra porta`);
    process.exit(1);
  } else {
    throw err;
  }
});

server.on("listening", () => {
  logger.info("SERVER", `✅ MusicSage rodando em http://localhost:${PORT}`);
  logger.info("SERVER", "Endpoints: /api/health | /api/library/stats | /api/recommendations | /api/playlists");
});

// ── Shutdown graceful (SIGTERM do Docker / SIGINT do Ctrl+C) ─────────────
// Docker envia SIGTERM e aguarda até 10 s antes do SIGKILL.
// Garantimos flush do cache antes de sair.
async function gracefulShutdown(signal) {
  logger.info("SERVER", `${signal} recebido — encerrando com flush do cache...`);
  try {
    await analysisCache.flush();
    logger.info("SERVER", "Cache salvo com sucesso.");
  } catch (err) {
    logger.warn("SERVER", `Falha ao salvar cache no shutdown: ${err.message}`);
  }
  server.close(() => process.exit(0));
  // Força saída após 8 s caso o servidor demore a fechar (antes do SIGKILL em 10 s)
  setTimeout(() => process.exit(0), 8_000).unref();
}

process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT",  () => gracefulShutdown("SIGINT"));
