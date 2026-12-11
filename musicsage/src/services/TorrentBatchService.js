/**
 * TorrentBatchService — jobs de download em lote pelo Stormbringer.
 *
 * Por que existe: o fluxo antigo de torrent exigia aprovação humana no card
 * "Pedidos do Hermes". O Hermes agora analisa os resultados torrent a torrent
 * (escolhe versão, respeita restrições do usuário tipo "1080p, cada episódio
 * < 2GB") e dispara direto, igual ao fluxo do TideCaller. Este serviço dá o
 * backend pra isso: um job multi-item onde cada item é um torrent que o Hermes
 * já escolheu (título + magnet/link), com estado por item e conclusão
 * propagada pro canal do Hermes (resolve a linha do requests.md).
 *
 * O "análise" fica de fora de propósito — é trabalho do agente (Hermes), não
 * do backend. Aqui só gerencia: enfileirar itens, baixar, reportar estado.
 */
import { EventEmitter } from "events";

const MAX_CONCURRENT_DOWNLOADS = 3;
const ITEM_TIMEOUT_MS = 40 * 60 * 1000; // 40 min por item (torrents grandes demoram)

let _jobSeq = 0;

class TorrentBatchService extends EventEmitter {
  /**
   * @param {object} dm  instância do DownloadManager (Stormbringer)
   * @param {object} opts
   * @param {function} opts.log      logger(level, msg)
   * @param {function} opts.onItemDone (hermesId, label, source) — conclui pedido Hermes
   */
  constructor(dm, { log = () => {}, onItemDone = null } = {}) {
    super();
    this.dm = dm;
    this._log = log;
    this._onItemDone = onItemDone;
    /** jobId → job */
    this.jobs = new Map();
    /** infoHash → { jobId, itemId } — para eventos do DM acharem o job certo */
    this.hashIndex = new Map();
    // Casamento item↔infoHash acontece no .then() da promise do addTorrent
    // (resolve nos metadados com torrentInfo.infoHash) — o evento 'added' não
    // é usado para casar porque não dá para saber de qual item é.
    dm.on("added", () => {});
    // Conclusão/erro reais por infoHash — independente de wiring externo
    dm.on("completed", (ti) => { if (ti?.infoHash) this.markCompletedByHash(ti.infoHash); });
    dm.on("error", ({ torrentInfo, error } = {}) => {
      if (torrentInfo?.infoHash) this.markErrorByHash(torrentInfo.infoHash, error);
    });
  }

  /**
   * Cria um job em lote.
   * @param {object} spec
   * @param {string} spec.label     descrição humana ("Better Call Saul T5")
   * @param {string} spec.type      "music" | "movie" | "series" (tipo do DM)
   * @param {Array}  spec.items     [{ title, magnet?, link?, label? }]
   * @param {string|null} spec.hermesId  pedido do requests.md que originou (opcional)
   */
  createJob({ label, type, items, hermesId = null }) {
    if (!label?.trim()) throw new Error("'label' é obrigatório");
    if (!["music", "movie", "series"].includes(type)) {
      throw new Error(`'type' deve ser music|movie|series — recebido ${type}`);
    }
    if (!Array.isArray(items) || items.length === 0) {
      throw new Error("'items' deve ter ao menos um torrent");
    }
    for (const it of items) {
      if (!it.magnet?.trim() && !it.link?.trim()) {
        throw new Error(`item sem magnet nem link: "${it.title || "?"}"`);
      }
    }

    const jobId = `tb${++_jobSeq}-${Date.now()}`;
    const job = {
      jobId,
      label: label.trim(),
      type,
      hermesId,
      status: "running",
      startedAt: new Date().toISOString(),
      finishedAt: null,
      lastError: null,
      items: items.map((it, i) => ({
        id: `${jobId}-i${i}`,
        title: it.title || it.magnet || it.link,
        label: it.label || it.title || `item ${i + 1}`,
        magnet: it.magnet?.trim() || null,
        link: it.link?.trim() || null,
        infoHash: null,
        status: "pending", // pending|downloading|done|error|cancelled
        error: null,
        startedAt: null,
        finishedAt: null,
      })),
    };
    this.jobs.set(jobId, job);
    this._log("info", `TorrentBatch job ${jobId} criado: "${job.label}" (${job.items.length} item(ns), type=${type})`);
    this._pump(job);
    return job;
  }

  /** Inicia os próximos itens respeitando o limite de concorrência. */
  _pump(job) {
    if (job.status !== "running") return;
    const active = job.items.filter((i) => i.status === "downloading").length;
    let slots = MAX_CONCURRENT_DOWNLOADS - active;
    for (const item of job.items) {
      if (slots <= 0) break;
      if (item.status !== "pending") continue;
      slots--;
      this._startItem(job, item);
    }
  }

  /**
   * Casamento item↔infoHash: 100% via .then() da promise do addTorrent, que
   * resolve nos METADADOS do torrent trazendo torrentInfo.infoHash.
   * O evento 'added' NÃO é usado para casar (não há como saber de qual item
   * é — um item que falha sem emitir 'added' desalinharia qualquer fila FIFO).
   * O registro no hashIndex é idempotente (Map.set).
   */

  async _startItem(job, item) {
    item.status = "downloading";
    item.startedAt = new Date().toISOString();
    const id = item.magnet || item.link;
    this._log("info", `TorrentBatch ${job.jobId}: iniciando "${item.label}"`);

    // Timeout duro: torrent que não pega metadados/peers não pode travar o job
    const timeout = setTimeout(() => {
      if (item.status === "downloading" && item.infoHash) {
        try { this.dm.removeTorrent(item.infoHash, false); } catch { /* já morreu */ }
      }
      if (item.status === "downloading") {
        this._finishItem(job, item, "error", `timeout de ${ITEM_TIMEOUT_MS / 60000}min sem conclusão`);
      }
    }, ITEM_TIMEOUT_MS);

    try {
      // addTorrent resolve magnet E url de .torrent (redirect p/ magnet incluso)
      // e lança sincronamente se o id for inválido.
      // IMPORTANTE: a promise do addTorrent resolve nos METADADOS do torrent —
      // não no fim do download. A conclusão real chega pelo evento "completed"
      // do DownloadManager (escutado no getTorrentBatch → markCompletedByHash).
      // A promise aqui serve só para: (a) capturar o infoHash cedo e (b)
      // detectar erro de validação/metadata. Erros pós-metadata vêm do
      // evento "error" do DM (markErrorByHash).
      const p = this.dm.addTorrent(id, job.type, {
        batchJobId: job.jobId,
        batchItemId: item.id,
        hermesId: job.hermesId,
        batchLabel: job.label,
      });
      // Registra o hash NO MOMENTO em que o torrentInfo é conhecido — anexado
      // imediatamente à promise (antes de qualquer outro .then/emit encadeado
      // por chamadores, garantindo ordem sobre o evento "completed").
      p.then((ti) => {
        if (ti?.infoHash) {
          item.infoHash = ti.infoHash;
          this.hashIndex.set(ti.infoHash, { jobId: job.jobId, itemId: item.id });
        }
        // NÃO marca done aqui — aguarda o evento "completed" do DM.
        return ti;
      }).catch((err) => {
        clearTimeout(timeout);
        if (item.status === "downloading") {
          this._finishItem(job, item, "error", err?.message || String(err));
        }
      });
    } catch (err) {
      clearTimeout(timeout);
      this._finishItem(job, item, "error", err?.message || String(err));
    }
  }

  _finishItem(job, item, status, error = null) {
    if (item.status === status) return; // idempotente
    if (["done", "error", "cancelled"].includes(item.status)) return;
    item.status = status;
    item.error = error;
    item.finishedAt = new Date().toISOString();
    this._log(status === "done" ? "info" : "error",
      `TorrentBatch ${job.jobId}: "${item.label}" → ${status}${error ? ` (${error})` : ""}`);

    const doneCount = job.items.filter((i) => ["done", "error", "cancelled"].includes(i.status)).length;
    if (doneCount === job.items.length) {
      const done = job.items.filter((i) => i.status === "done").length;
      const err = job.items.filter((i) => i.status === "error").length;
      job.status = err === 0 && done > 0 ? "done" : err === job.items.length ? "error" : "partial";
      job.finishedAt = new Date().toISOString();
      this._log("info", `TorrentBatch ${job.jobId} finalizado: ${done}/${job.items.length} ok${err ? `, ${err} erro(s)` : ""}`);
      if (job.hermesId && done > 0 && this._onItemDone) {
        this._onItemDone(job.hermesId, `${job.label}: ${done}/${job.items.length} itens`, "torrent");
      }
    } else {
      this._pump(job);
    }
  }

  /** Marca item como concluído a partir de infoHash (evento 'completed' do DM). */
  markCompletedByHash(infoHash) {
    const ref = this.hashIndex.get(infoHash);
    if (!ref) return false;
    const job = this.jobs.get(ref.jobId);
    const item = job?.items.find((i) => i.id === ref.itemId);
    if (!job || !item) return false;
    if (item.status === "downloading") this._finishItem(job, item, "done");
    return true;
  }

  /** Marca item com erro a partir de infoHash (evento 'error' do DM). */
  markErrorByHash(infoHash, error) {
    const ref = this.hashIndex.get(infoHash);
    if (!ref) return false;
    const job = this.jobs.get(ref.jobId);
    const item = job?.items.find((i) => i.id === ref.itemId);
    if (!job || !item) return false;
    if (item.status === "downloading") this._finishItem(job, item, "error", String(error?.message || error || "").slice(0, 200));
    return true;
  }

  /** Estado completo de um job (com progresso ao vivo do DM). */
  getJob(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    const active = new Map(this.dm.getActiveTorrents().map((t) => [t.infoHash, t]));
    return {
      ...job,
      items: job.items.map((i) => {
        const t = i.infoHash ? active.get(i.infoHash) : null;
        return {
          ...i,
          progress: t ? Math.round(t.progress ?? 0) : (i.status === "done" ? 100 : null),
          downloadSpeed: t?.downloadSpeed ?? null,
          peers: t?.peers ?? null,
        };
      }),
    };
  }

  /** Lista resumida de todos os jobs (pra fila unificada). */
  listJobs() {
    return Array.from(this.jobs.values()).map((j) => {
      const done = j.items.filter((i) => i.status === "done").length;
      const total = j.items.length;
      return {
        jobId: j.jobId, label: j.label, type: j.type, status: j.status,
        hermesId: j.hermesId, startedAt: j.startedAt, finishedAt: j.finishedAt,
        lastError: j.lastError,
        stage: `${done}/${total} itens`,
        items: j.items.map((i) => ({ id: i.id, label: i.label, status: i.status, error: i.error })),
      };
    });
  }

  /** Cancela job: mata torrents em andamento e marca pendentes como cancelled. */
  cancelJob(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) return false;
    if (["done", "partial", "error"].includes(job.status)) {
      return { ok: false, reason: `Job já finalizado (${job.status})` };
    }
    for (const item of job.items) {
      if (item.status === "downloading" && item.infoHash) {
        try { this.dm.removeTorrent(item.infoHash, true); } catch { /* nada a remover */ }
        this._finishItem(job, item, "cancelled", "job cancelado");
      } else if (item.status === "pending") {
        this._finishItem(job, item, "cancelled", "job cancelado");
      }
    }
    if (job.status === "running") {
      job.status = "cancelled";
      job.finishedAt = new Date().toISOString();
    }
    this._log("warn", `TorrentBatch ${jobId} cancelado`);
    return { ok: true };
  }

  /** Re-enfileira itens com erro (mesma mecânica do retry do TideCaller). */
  retryJob(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    const failed = job.items.filter((i) => i.status === "error");
    if (!failed.length) return { ok: false, reason: "Nenhum item com erro para re-tentar" };
    for (const item of failed) {
      item.status = "pending";
      item.error = null;
      item.startedAt = null;
      item.finishedAt = null;
      if (item.infoHash) { this.hashIndex.delete(item.infoHash); item.infoHash = null; }
    }
    job.status = "running";
    job.finishedAt = null;
    this._log("info", `TorrentBatch ${jobId}: re-enfileirando ${failed.length} item(ns)`);
    this._pump(job);
    return { ok: true, retried: failed.length };
  }
}

export default TorrentBatchService;
