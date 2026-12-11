/**
 * Testes unitários do TorrentBatchService — mock do DownloadManager.
 *
 * O mock replica o contrato REAL do DownloadManager:
 *   - addTorrent() resolve NOS METADADOS (não no fim do download)
 *   - conclusão real = evento "completed" emitido no EventEmitter do DM
 */
import TorrentBatchService from "../../src/services/TorrentBatchService.js";

/** Mock mínimo do DownloadManager: promise=metadata; done via evento "completed". */
function makeMockDm({ failIds = [], resolveAfter = 10, completeAfter = 30 } = {}) {
  const dm = {
    active: [],
    listeners: {},
    failIds,
    on(ev, fn) { (this.listeners[ev] ??= []).push(fn); },
    emit(ev, arg) { (this.listeners[ev] || []).forEach((fn) => fn(arg)); },
    getActiveTorrents() { return this.active; },
    removeTorrent(hash, _del) {
      this.active = this.active.filter((t) => t.infoHash !== hash);
    },
    addTorrent(id, _type, _meta) {
      if (this.failIds.some((f) => id.includes(f))) return Promise.reject(new Error(`falha simulada: ${id.slice(0, 30)}`));
      // hash único por magnet — mocks antigos colidiam (todos os magnets fatiados
      // no mesmo trecho geravam o mesmo infoHash e o casamento por hash quebrava)
      const hash = "hash-" + id.slice(6, 46);
      const ti = { infoHash: hash, name: id.slice(0, 30), progress: 0 };
      this.active.push(ti);
      // contrato real: 'added' dispara no infoHash, antes dos metadados
      this.emit("added", ti);
      // Contrato real do DownloadManager: a promise resolve NOS METADADOS
      // (bem antes do fim do download). O evento 'completed' é disparado
      // independente, num tempo qualquer DEPOIS do resolve — nunca antes.
      return new Promise((resolve) => {
        setTimeout(() => {
          resolve(ti); // metadados — promise resolve aqui
          setTimeout(() => {
            ti.progress = 100;
            this.emit("completed", ti); // fim real do download, depois do resolve
          }, completeAfter);
        }, resolveAfter);
      });
    },
  };
  return dm;
}

const makeItem = (title) => ({
  title,
  magnet: `magnet:?xt=urn:btih:${title.replace(/\W/g, "").padEnd(40, "0").slice(0, 40)}`,
});

describe("TorrentBatchService", () => {
  test("valida payload: rejeita sem label, type inválido, sem items, item sem magnet/link", () => {
    const svc = new TorrentBatchService(makeMockDm());
    expect(() => svc.createJob({ type: "series", items: [makeItem("a")] })).toThrow("'label'");
    expect(() => svc.createJob({ label: "x", type: "foo", items: [makeItem("a")] })).toThrow("'type'");
    expect(() => svc.createJob({ label: "x", type: "series", items: [] })).toThrow("'items'");
    expect(() => svc.createJob({ label: "x", type: "series", items: [{ title: "sem id" }] })).toThrow("sem magnet nem link");
  });

  test("job de 3 itens todos ok → status done, itens done, hermesId resolvido", async () => {
    const dm = makeMockDm();
    const resolved = [];
    const svc = new TorrentBatchService(dm, { onItemDone: (h, d, s) => resolved.push({ h, d, s }) });
    const job = svc.createJob({
      label: "Teste T5", type: "series", hermesId: "req-1",
      items: [makeItem("ep1"), makeItem("ep2"), makeItem("ep3")],
    });
    await new Promise((r) => setTimeout(r, 300));
    const state = svc.getJob(job.jobId);
    expect(state.status).toBe("done");
    expect(state.items.every((i) => i.status === "done")).toBe(true);
    expect(resolved).toEqual([{ h: "req-1", d: expect.stringContaining("3/3"), s: "torrent" }]);
  });

  test("item com erro → status partial; retry refaz e conclui", async () => {
    const dm = makeMockDm({ failIds: ["ep2"] });
    const svc = new TorrentBatchService(dm);
    const job = svc.createJob({
      label: "Parcial", type: "series",
      items: [makeItem("ep1"), makeItem("ep2"), makeItem("ep3")],
    });
    await new Promise((r) => setTimeout(r, 500));
    let state = svc.getJob(job.jobId);
    expect(state.status).toBe("partial");
    expect(state.items.find((i) => i.label === "ep2").status).toBe("error");

    // retry: agora o mock não falha mais
    dm.failIds = [];
    const r = svc.retryJob(job.jobId);
    expect(r.ok).toBe(true);
    // Polling — o item re-enfileirado depende do event loop do mock
    await new Promise((resolve) => {
      const t0 = Date.now();
      const iv = setInterval(() => {
        const j = svc.getJob(job.jobId);
        if (j.status === "done" || Date.now() - t0 > 5000) { clearInterval(iv); resolve(); }
      }, 50);
    });
    state = svc.getJob(job.jobId);
    expect(state.status).toBe("done");
    expect(state.items.every((i) => i.status === "done")).toBe(true);
  });

  test("todos com erro → status error, sem resolve do hermesId com done>0", async () => {
    const dm = makeMockDm({ failIds: ["ep"] });
    const resolved = [];
    const svc = new TorrentBatchService(dm, { onItemDone: (h) => resolved.push(h) });
    const job = svc.createJob({ label: "Tudo errado", type: "movie", hermesId: "req-9", items: [makeItem("ep1")] });
    await new Promise((r) => setTimeout(r, 200));
    expect(svc.getJob(job.jobId).status).toBe("error");
    expect(resolved).toEqual([]);
  });

  test("cancelJob mata torrents ativos e marca itens cancelled", async () => {
    const dm = makeMockDm({ resolveAfter: 20, completeAfter: 60_000 }); // metadados ok, nunca completa
    const svc = new TorrentBatchService(dm);
    const job = svc.createJob({
      label: "Cancelar", type: "series",
      items: [makeItem("ep1"), makeItem("ep2"), makeItem("ep3")],
    });
    // aguarda o resolve de metadados registrar o infoHash dos 3 itens
    await new Promise((r) => setTimeout(r, 200));
    const activeBefore = dm.getActiveTorrents().length;
    expect(activeBefore).toBe(3);
    const result = svc.cancelJob(job.jobId);
    expect(result.ok).toBe(true);
    expect(dm.getActiveTorrents().length).toBe(0);
    const state = svc.getJob(job.jobId);
    expect(["cancelled", "partial"]).toContain(state.status);
    expect(state.items.every((i) => i.status === "cancelled")).toBe(true);
  });

  test("concorrência limitada: 5 itens, no máx 3 downloading simultâneos", async () => {
    const dm = makeMockDm({ resolveAfter: 60 });
    const svc = new TorrentBatchService(dm);
    const job = svc.createJob({
      label: "Concorrência", type: "series",
      items: [1, 2, 3, 4, 5].map((n) => makeItem(`ep${n}`)),
    });
    // logo após o pump inicial: no máx 3 ativos
    await new Promise((r) => setTimeout(r, 20));
    let downloading = svc.getJob(job.jobId).items.filter((i) => i.status === "downloading").length;
    expect(downloading).toBeLessThanOrEqual(3);
    await new Promise((r) => setTimeout(r, 500));
    const state = svc.getJob(job.jobId);
    expect(state.status).toBe("done");
  });

  test("fluxo real de eventos: promise indexa hash, 'completed' conclui item", async () => {
    const dm = makeMockDm({ resolveAfter: 30, completeAfter: 200 }); // completa depois
    const svc = new TorrentBatchService(dm);
    const job = svc.createJob({ label: "Via evento", type: "series", items: [makeItem("epX")] });
    // 1) promise de metadados registra o infoHash
    await new Promise((r) => setTimeout(r, 100));
    const hash = dm.getActiveTorrents()[0].infoHash;
    const state = svc.getJob(job.jobId);
    expect(state.items[0].infoHash).toBe(hash);
    // item ainda downloading (promise ≠ conclusão)
    expect(state.items[0].status).toBe("downloading");
    // 2) evento 'completed' do DM conclui o item
    await new Promise((r) => setTimeout(r, 300));
    const after = svc.getJob(job.jobId);
    expect(after.items[0].status).toBe("done");
    expect(after.status).toBe("done");
  });

  test("listJobs expõe stage N/M itens", async () => {
    const dm = makeMockDm();
    const svc = new TorrentBatchService(dm);
    const job = svc.createJob({ label: "Stage", type: "series", items: [makeItem("a"), makeItem("b")] });
    await new Promise((r) => setTimeout(r, 200));
    const listed = svc.listJobs().find((j) => j.jobId === job.jobId);
    expect(listed.stage).toBe("2/2 itens");
  });
});
