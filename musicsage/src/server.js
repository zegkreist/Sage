import express from "express";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { healthRouter } from "./routes/health.js";
import { libraryRouter } from "./routes/library.js";
import { recommendationsRouter } from "./routes/recommendations.js";
import { playlistsRouter } from "./routes/playlists.js";
import { embeddingsRouter } from "./routes/embeddings.js";
import { toolsRouter } from "./routes/tools.js";
import { audioRouter } from "./routes/audio.js";
import { logsRouter } from "./routes/logs.js";
import { plexRouter } from "./routes/plex.js";
import { lyricsRouter } from "./routes/lyrics.js";
import { jobsRouter } from "./routes/jobs.js";
import { favoritesRouter } from "./routes/favorites.js";
import { weeklyRouter } from "./routes/weekly.js";
import { hermesRouter } from "./routes/hermes.js";
import { JobRunner } from "./services/JobRunner.js";
import { FavoritesService } from "./services/FavoritesService.js";
import { logger } from "./logger.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * Factory do servidor Express.
 * Recebe os serviços como dependências (facilita testes com mocks).
 *
 * @param {{ libraryScanner, historyService, recommendationEngine, playlistBuilder }} deps
 * @returns {import('express').Application}
 */
export function createServer({ libraryScanner, historyService, recommendationEngine, playlistBuilder, mediaServer, embeddingService, clusteringService, metricsService, analyzer, audioAnalyzer, analysisCache, lyricsService, favoritesService, weeklyDiscoveryService, hermesInbox, wrappedService } = {}) {
  const app = express();

  app.use(express.json({ limit: '10mb' })); // tracks Plex são ~3KB cada; playlists grandes podem exceder 100 KB

  // Serve frontend estático de public/
  app.use(express.static(join(__dirname, "../public")));

  // Prefixo /api para todas as rotas
  const router = express.Router();

  // Log de cada request /api: method, path, status, ms
  // Exclui /health para não poluir o log com pings do Docker/uptime
  router.use((req, res, next) => {
    const start = Date.now();
    res.on("finish", () => {
      if (req.path === "/health") return;
      logger.http(req.method, "/api" + req.path, res.statusCode, Date.now() - start);
    });
    next();
  });

  const jobRunner = new JobRunner();
  const favSvc = favoritesService ?? new FavoritesService();
  // Porta estreita: quem só publica playlist não precisa do provider inteiro
  const mediaPlaylists = mediaServer?.playlists ?? null;

  healthRouter(router);
  logsRouter(router);
  libraryRouter(router, { libraryScanner, historyService, metricsService, audioAnalyzer, analysisCache, playlistBuilder, mediaServer, favoritesService: favSvc, wrappedService });
  recommendationsRouter(router, { recommendationEngine, jobRunner });
  playlistsRouter(router, { playlistBuilder, mediaPlaylists, analysisCache, jobRunner, favoritesService: favSvc });
  favoritesRouter(router, { favoritesService: favSvc, mediaServer, libraryScanner });
  weeklyRouter(router, { weeklyDiscoveryService, jobRunner });
  embeddingsRouter(router, { embeddingService, clusteringService, playlistBuilder, analysisCache });
  audioRouter(router, { analyzer, embeddingService, audioAnalyzer, playlistBuilder, mediaPlaylists, analysisCache, libraryScanner });
  lyricsRouter(router, { lyricsService, libraryScanner });
  toolsRouter(router, { hermesInbox });
  hermesRouter(router, { hermesInbox, libraryScanner });
  plexRouter(router, { mediaServer });
  jobsRouter(router, { jobRunner });

  app.use("/api", router);

  // SPA: qualquer rota não-/api cai no index.html
  app.get("*", (req, res, next) => {
    if (req.path.startsWith("/api")) return next();
    res.sendFile(join(__dirname, "../public/index.html"));
  });

  // 404 para /api não encontradas
  app.use((_req, res) => {
    res.status(404).json({ error: "Rota não encontrada" });
  });

  return app;
}
