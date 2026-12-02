<script>
  /**
   * WrappedStories — stories em tela cheia estilo Spotify Wrapped 2026.
   *
   * Cada story é um card 1080×1920 renderizado em canvas, exibido com preview
   * escalado e navegável (tap esquerda/direita, barras de progresso, auto-advance).
   * Botão compartilhar usa Web Share API (WhatsApp/Instagram direto no celular)
   * com fallback de download.
   *
   * Uso: <WrappedStories show={bindable} data={wrapped} periodLabel="2026" />
   */
  import { tick } from 'svelte';

  let { show = $bindable(false), data = null, year = 2026 } = $props();

  const W = 1080, H = 1920;
  const MONTHS = ['jan','fev','mar','abr','mai','jun','jul','ago','set','out','nov','dez'];

  let canvas   = $state(null);
  let idx      = $state(0);
  let paused   = $state(false);
  let progress = $state(0);       // 0..1 do story atual
  let hint     = $state('');
  let sharing  = $state(false);

  let rafId = null, startedAt = 0, pausedAt = 0, elapsed = 0;
  const DURATION = 6000;

  // ── Stories: [id, label] — render função escolhe o desenho ──────────────
  const STORY_LIST = $derived.by(() => {
    if (!data) return [];
    const s = [];
    s.push('intro');
    s.push('minutes');
    if (data.introTrack) s.push('firstplay');
    if (data.listeningAge) s.push('age');
    if (data.soundStatus) s.push('status');
    s.push('artists');
    if (data.topArtists?.length) s.push('cards');       // F2: cards colecionáveis
    s.push('tracks');
    if (data.topGenres?.length) s.push('genres');        // F2b: top gêneros
    if (data.topSubgenres?.length) s.push('subgenres');  // F2c: subgêneros
    if (data.topAlbums?.length) s.push('albums');
    if (data.discoveries && data.discoveries < data.summary.uniqueArtists) s.push('discoveries'); // F2: descobertas (só faz sentido com história prévia na lib)
    s.push('receipts');
    if (data.timeMachine) s.push('timemachine');         // F2: ano anterior
    s.push('end');
    return s;
  });

  $effect(() => { if (!show) resetAnim(); });

  function resetAnim() {
    cancelAnimationFrame(rafId);
    progress = 0; elapsed = 0; paused = false;
  }

  function startTimer() {
    cancelAnimationFrame(rafId);
    startedAt = performance.now() - elapsed;
    const loop = (now) => {
      if (paused) return;
      elapsed = now - startedAt;
      progress = Math.min(elapsed / DURATION, 1);
      if (progress >= 1) { next(); return; }
      rafId = requestAnimationFrame(loop);
    };
    rafId = requestAnimationFrame(loop);
  }

  function next() { goto(idx + 1); }
  function prev() { goto(idx - 1); }
  function goto(i) {
    elapsed = 0; progress = 0;
    idx = Math.max(0, Math.min(i, STORY_LIST.length - 1));
    tick().then(() => renderCurrent());
  }
  function togglePause() { paused = !paused; if (!paused) startTimer(); }

  // ── Canvas helpers ──────────────────────────────────────────────────────
  function loadImg(src) {
    return new Promise((resolve) => {
      if (!src) return resolve(null);
      const img = new Image();
      const t = setTimeout(() => resolve(null), 3000);
      img.onload  = () => { clearTimeout(t); resolve(img); };
      img.onerror = () => { clearTimeout(t); resolve(null); };
      img.src = `/api/library/thumb?path=${encodeURIComponent(src)}`;
    });
  }
  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x+r,y); ctx.arcTo(x+w,y,x+w,y+h,r); ctx.arcTo(x+w,y+h,x,y+h,r);
    ctx.arcTo(x,y+h,x,y,r); ctx.arcTo(x,y,x+w,y,r); ctx.closePath();
  }
  function truncate(ctx, text, maxW) {
    if (!text) return '';
    if (ctx.measureText(text).width <= maxW) return text;
    let t = text;
    while (t.length > 1 && ctx.measureText(t+'…').width > maxW) t = t.slice(0,-1);
    return t+'…';
  }
  function shortFmt(n) {
    if (n == null) return '?';
    if (n >= 1_000_000) return (n/1e6).toFixed(1).replace('.0','')+'M';
    if (n >= 1000) return (n/1000).toFixed(1).replace('.0','')+'k';
    return String(n);
  }
  function fmtDate(ts) {
    if (!ts) return '';
    const d = new Date(ts*1000);
    return d.toLocaleDateString('pt-BR', { day:'2-digit', month:'short' });
  }
  function drawBg(ctx, c1='#7c6af5', c2='#1db954') {
    const g = ctx.createLinearGradient(0,0,W*0.6,H);
    g.addColorStop(0,'#08080f'); g.addColorStop(0.5,'#0d0d22'); g.addColorStop(1,'#070710');
    ctx.fillStyle = g; ctx.fillRect(0,0,W,H);
    const r1 = ctx.createRadialGradient(W,0,0,W,0,800);
    r1.addColorStop(0,c1+'26'); r1.addColorStop(1,'transparent');
    ctx.fillStyle=r1; ctx.fillRect(0,0,W,H);
    const r2 = ctx.createRadialGradient(0,H,0,0,H,700);
    r2.addColorStop(0,c2+'18'); r2.addColorStop(1,'transparent');
    ctx.fillStyle=r2; ctx.fillRect(0,0,W,H);
  }
  function drawBrand(ctx) {
    ctx.textAlign='center';
    ctx.font='600 34px Inter, system-ui, sans-serif';
    ctx.fillStyle='rgba(255,255,255,0.45)';
    ctx.fillText(`SAGE WRAPPED · ${year}`, W/2, 108);
  }
  function bigNumber(ctx, value, label, color='#7c6af5', y=880) {
    ctx.textAlign='center';
    ctx.font='900 190px Inter, system-ui, sans-serif';
    ctx.fillStyle=color;
    ctx.fillText(value, W/2, y);
    ctx.font='600 56px Inter, system-ui, sans-serif';
    ctx.fillStyle='#ffffff';
    ctx.fillText(label, W/2, y+90);
  }
  function header(ctx, title) {
    ctx.textAlign='center';
    ctx.font='800 68px Inter, system-ui, sans-serif';
    ctx.fillStyle='#ffffff';
    const lines = wrapText(ctx, title, W-180);
    let y = 420;
    for (const l of lines) { ctx.fillText(l, W/2, y); y += 86; }
    return y;
  }
  function wrapText(ctx, text, maxW) {
    const words = text.split(' ');
    const lines=[]; let cur='';
    for (const w of words) {
      const test = cur ? cur+' '+w : w;
      if (ctx.measureText(test).width > maxW && cur) { lines.push(cur); cur=w; }
      else cur=test;
    }
    if (cur) lines.push(cur);
    return lines;
  }

  // ── Render de cada story ────────────────────────────────────────────────
  async function renderCurrent() {
    if (!canvas || !data) return;
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0,0,W,H);
    ctx.textBaseline = 'alphabetic';
    const kind = STORY_LIST[idx];

    switch (kind) {
      case 'intro':     drawIntro(ctx); break;
      case 'minutes':   await drawMinutes(ctx); break;
      case 'firstplay': await drawFirstPlay(ctx); break;
      case 'age':       drawAge(ctx); break;
      case 'status':    drawStatus(ctx); break;
      case 'artists':   await drawTopList(ctx, 'artists'); break;
      case 'cards':     await drawCards(ctx); break;
      case 'tracks':    await drawTopList(ctx, 'tracks'); break;
      case 'genres':    await drawGenres(ctx); break;
      case 'subgenres': await drawSubgenres(ctx); break;
      case 'albums':    await drawTopList(ctx, 'albums'); break;
      case 'discoveries': await drawDiscoveries(ctx); break;
      case 'receipts':  drawReceipts(ctx); break;
      case 'timemachine': await drawTimeMachine(ctx); break;
      case 'end':       drawEnd(ctx); break;
    }
  }

  function drawIntro(ctx) {
    drawBg(ctx);
    drawBrand(ctx);
    ctx.textAlign='center';
    ctx.font='900 96px Inter, sans-serif'; ctx.fillStyle='#ffffff';
    ctx.fillText('SAGE', W/2, 820);
    ctx.font='900 130px Inter, sans-serif';
    const g = ctx.createLinearGradient(W/2-300,0,W/2+300,0);
    g.addColorStop(0,'#7c6af5'); g.addColorStop(1,'#1db954');
    ctx.fillStyle=g;
    ctx.fillText(`WRAPPED`, W/2, 960);
    ctx.fillStyle=g;
    ctx.fillText(`${year}`, W/2, 1100);
    ctx.font='500 40px Inter, sans-serif'; ctx.fillStyle='#8888aa';
    ctx.fillText('Seu ano em música', W/2, 1220);
  }

  async function drawMinutes(ctx) {
    drawBg(ctx, '#7c6af5', '#1db954');
    drawBrand(ctx);
    const s = data.summary;
    ctx.textAlign='center';
    ctx.font='600 44px Inter, sans-serif'; ctx.fillStyle='#8888aa';
    ctx.fillText('Você ouviu', W/2, 620);
    ctx.font='900 170px Inter, sans-serif'; ctx.fillStyle='#7c6af5';
    ctx.fillText(shortFmt(s.totalMinutes), W/2, 830);
    ctx.font='700 60px Inter, sans-serif'; ctx.fillStyle='#ffffff';
    ctx.fillText('MINUTOS', W/2, 920);
    ctx.font='500 44px Inter, sans-serif'; ctx.fillStyle='#8888aa';
    ctx.fillText(`= ${s.totalHours} horas · ${s.totalDays} dias de música`, W/2, 1030);
    // mini stats
    const stats=[['▶', shortFmt(s.totalPlays),'plays'],['♪', shortFmt(s.uniqueTracks),'faixas'],['◈', shortFmt(s.uniqueArtists),'artistas'],['💿', shortFmt(s.uniqueAlbums),'álbuns']];
    const bw=210, gap=20, total=stats.length*bw+(stats.length-1)*gap, x0=(W-total)/2;
    stats.forEach(([ic,v,l],i)=>{
      const bx=x0+i*(bw+gap), by=1250;
      roundRect(ctx,bx,by,bw,240,28);
      ctx.fillStyle='rgba(255,255,255,0.05)'; ctx.fill();
      roundRect(ctx,bx,by,bw,240,28);
      ctx.strokeStyle='rgba(255,255,255,0.1)'; ctx.lineWidth=2; ctx.stroke();
      ctx.font='56px sans-serif'; ctx.fillText(ic, bx+bw/2, by+80);
      ctx.font='800 54px Inter'; ctx.fillStyle='#fff'; ctx.fillText(v, bx+bw/2, by+155);
      ctx.font='400 30px Inter'; ctx.fillStyle='#8888aa'; ctx.fillText(l, bx+bw/2, by+200);
    });
  }

  async function drawFirstPlay(ctx) {
    drawBg(ctx, '#1db954', '#7c6af5');
    drawBrand(ctx);
    const t = data.introTrack;
    ctx.textAlign='center';
    ctx.font='600 44px Inter, sans-serif'; ctx.fillStyle='#8888aa';
    ctx.fillText('Sua primeira faixa de ' + year, W/2, 560);
    if (t.thumb) {
      const img = await loadImg(t.thumb);
      if (img) {
        const sz=520, x=(W-sz)/2;
        ctx.save();
        roundRect(ctx,x,660,sz,sz,36); ctx.clip();
        ctx.drawImage(img,x,660,sz,sz);
        ctx.restore();
      }
    }
    ctx.font='800 76px Inter, sans-serif'; ctx.fillStyle='#ffffff';
    ctx.fillText(truncate(ctx,t.title,900), W/2, 1330);
    ctx.font='500 48px Inter, sans-serif'; ctx.fillStyle='#1db954';
    ctx.fillText(t.artist, W/2, 1400);
    ctx.font='400 40px Inter, sans-serif'; ctx.fillStyle='#8888aa';
    ctx.fillText(fmtDate(t.playedAt), W/2, 1480);
  }

  function drawAge(ctx) {
    drawBg(ctx, '#f59e0b', '#7c6af5');
    drawBrand(ctx);
    const a = data.listeningAge;
    ctx.textAlign='center';
    ctx.font='600 48px Inter, sans-serif'; ctx.fillStyle='#8888aa';
    ctx.fillText('Sua idade musical', W/2, 520);
    // ano médio ponderado — número real tipo "1998"
    if (a.weightedYear) {
      ctx.font='900 200px Inter, sans-serif'; ctx.fillStyle='#f59e0b';
      ctx.fillText(String(a.weightedYear), W/2, 760);
      ctx.font='500 40px Inter, sans-serif'; ctx.fillStyle='#ffffff';
      ctx.fillText('o ano em que sua música nasceu', W/2, 840);
    } else {
      ctx.font='900 150px Inter, sans-serif'; ctx.fillStyle='#f59e0b';
      ctx.fillText(a.label.toUpperCase(), W/2, 760);
    }
    // frase de personalidade
    if (a.phrase) {
      ctx.font='600 44px Inter, sans-serif'; ctx.fillStyle='#ffffff';
      let y=980;
      for (const l of wrapText(ctx, a.phrase, W-180)){ ctx.fillText(l, W/2, y); y+=58; }
    }
    // distribuição por década (barras)
    const top3 = [[a.decade, a.share], [a.runnerUp, a.runnerUpShare]].filter(x=>x[0]);
    ctx.font='400 34px Inter, sans-serif'; ctx.fillStyle='#8888aa';
    const baseY=1250;
    top3.forEach(([dec,sh],i)=>{
      const by=baseY+i*70;
      ctx.textAlign='left';
      ctx.fillText(`anos ${String(dec).slice(2)}`, 140, by);
      // barra
      const bw=(sh/100)*(W-420);
      roundRect(ctx,340,by-32,bw,44,12);
      ctx.fillStyle= i===0 ? '#f59e0b' : 'rgba(245,158,11,0.4)'; ctx.fill();
      ctx.textAlign='right';
      ctx.font='700 34px Inter, sans-serif'; ctx.fillStyle='#ffffff';
      ctx.fillText(`${sh}%`, 340+bw+20, by);
      ctx.font='400 34px Inter, sans-serif'; ctx.fillStyle='#8888aa';
    });
    ctx.textAlign='center';
  }

function drawStatus(ctx) {
    drawBg(ctx, '#ec4899', '#7c6af5');
    drawBrand(ctx);
    const s = data.soundStatus;
    ctx.textAlign='center';
    ctx.font='600 48px Inter, sans-serif'; ctx.fillStyle='#8888aa';
    ctx.fillText('Seu status sonoro', W/2, 600);
    ctx.font='italic 900 110px Inter, serif'; ctx.fillStyle='#ec4899';
    const lines = wrapText(ctx, `“${s.label}”`, W-200);
    let y=780;
    for (const l of lines){ ctx.fillText(l, W/2, y); y+=130; }
    ctx.font='500 44px Inter, sans-serif'; ctx.fillStyle='#ffffff';
    ctx.fillText(s.desc, W/2, y+40);
    ctx.font='400 34px Inter, sans-serif'; ctx.fillStyle='#8888aa';
    ctx.fillText(`${s.repeatRate} plays por faixa · top 1 = ${s.topArtistShare}% do ano`, W/2, y+130);
  }

  async function drawTopList(ctx, kind) {
    const conf = {
      artists: { title:'Seus artistas do ano', items: data.topArtists.map(a=>({name:a.artist, count:a.playCount, thumb:a.thumb, sub:a.genre ? `${a.genre} · ${a.totalMinutes} min` : `${a.totalMinutes} min`})), color:'#7c6af5', label:'plays' },
      tracks:  { title:'Suas faixas do ano',   items: data.topTracks.map(t=>({name:t.title, count:t.playCount, thumb:t.thumb, sub:t.artist})), color:'#1db954', label:'plays' },
      albums:  { title:'Seus álbuns do ano',   items: data.topAlbums.map(a=>({name:a.title, count:a.playCount, thumb:a.thumb, sub:`${a.artist} · ${a.tracksPlayed}/${a.tracksTotal} faixas`})), color:'#f59e0b', label:'plays' },
    }[kind];
    drawBg(ctx, conf.color);
    drawBrand(ctx);
    ctx.textAlign='left';
    ctx.font='800 72px Inter, sans-serif'; ctx.fillStyle='#ffffff';
    const lines = wrapText(ctx, conf.title, W-160);
    let y=340;
    for (const l of lines){ ctx.fillText(l, 80, y); y+=88; }
    const top5 = conf.items.slice(0,5);
    const rowH=200, x0=80, w=W-160;
    for (let i=0;i<top5.length;i++){
      const it=top5[i], ry=y-20+i*rowH;
      roundRect(ctx,x0,ry,w,rowH-24,28);
      ctx.fillStyle='rgba(255,255,255,0.05)'; ctx.fill();
      roundRect(ctx,x0,ry,w,rowH-24,28);
      ctx.strokeStyle=conf.color+'44'; ctx.lineWidth=2; ctx.stroke();
      // rank
      ctx.font='900 64px Inter'; ctx.textAlign='center';
      ctx.fillStyle = i===0?conf.color : i<3?'#ffffffaa':'#5a5a78';
      ctx.fillText(String(i+1), x0+50, ry+118);
      // thumb
      if (it.thumb) {
        const img = await loadImg(it.thumb);
        if (img) {
          ctx.save();
          roundRect(ctx,x0+110,ry+18,140,140,20); ctx.clip();
          ctx.drawImage(img,x0+110,ry+18,140,140);
          ctx.restore();
        }
      }
      ctx.textAlign='left';
      ctx.font='700 44px Inter'; ctx.fillStyle='#ffffff';
      ctx.fillText(truncate(ctx,it.name,460), x0+280, ry+80);
      ctx.font='400 32px Inter'; ctx.fillStyle='#8888aa';
      ctx.fillText(truncate(ctx,it.sub||'',460), x0+280, ry+128);
      ctx.font='700 36px Inter'; ctx.textAlign='right'; ctx.fillStyle=conf.color;
      ctx.fillText(shortFmt(it.count), x0+w-40, ry+100);
    }
    ctx.textAlign='center';
    ctx.font='400 32px Inter'; ctx.fillStyle='#5a5a78';
    ctx.fillText('top 5 de '+year, W/2, y-20+5*rowH+40);
  }

  function drawReceipts(ctx) {
    drawBg(ctx, '#38bdf8', '#7c6af5');
    drawBrand(ctx);
    const months = data.receipts.months;
    const max = Math.max(...months, 1);
    ctx.textAlign='center';
    ctx.font='800 68px Inter'; ctx.fillStyle='#ffffff';
    ctx.fillText('Seus recibos', W/2, 400);
    ctx.font='500 38px Inter'; ctx.fillStyle='#8888aa';
    ctx.fillText('plays por mês em '+year, W/2, 470);
    // gráfico de barras
    const chartTop=580, chartH=760, barGap=18;
    const n=12, bw=(W-160-(n-1)*barGap)/n, x0=80;
    months.forEach((v,i)=>{
      const bh=Math.max((v/max)*chartH, v>0?12:4);
      const bx=x0+i*(bw+barGap), by=chartTop+chartH-bh;
      roundRect(ctx,bx,by,bw,bh,10);
      const g=ctx.createLinearGradient(0,by,0,by+bh);
      g.addColorStop(0,'#38bdf8'); g.addColorStop(1,'#7c6af5');
      ctx.fillStyle= v>0?g:'rgba(255,255,255,0.06)'; ctx.fill();
      ctx.font='400 26px Inter'; ctx.fillStyle='#5a5a78'; ctx.textAlign='center';
      ctx.fillText(MONTHS[i], bx+bw/2, chartTop+chartH+44);
      if (i===months.indexOf(max)) {
        ctx.font='700 30px Inter'; ctx.fillStyle='#38bdf8';
        ctx.fillText(shortFmt(v), bx+bw/2, by-16);
      }
    });
    // mês destaque
    const bestM=months.indexOf(max);
    ctx.textAlign='center';
    ctx.font='600 44px Inter'; ctx.fillStyle='#ffffff';
    ctx.fillText(`Pico: ${MONTHS[bestM]} com ${shortFmt(max)} plays`, W/2, 1500);
  }

  function drawEnd(ctx) {
    drawBg(ctx, '#1db954', '#7c6af5');
    drawBrand(ctx);
    ctx.textAlign='center';
    ctx.font='900 110px Inter'; ctx.fillStyle='#ffffff';
    ctx.fillText('É isso!', W/2, 830);
    ctx.font='500 44px Inter'; ctx.fillStyle='#8888aa';
    ctx.fillText(`${data.summary.totalPlays} plays · ${data.summary.totalHours} h`, W/2, 920);
    ctx.font='600 40px Inter'; ctx.fillStyle='#1db954';
    ctx.fillText('Compartilhe com o botão abaixo ↓', W/2, 1080);
  }

  // ── F2: cards colecionáveis (estilo figurinha Pokémon) ─────────────────
  const RARITY_COLOR = { 'lendária':'#f59e0b', 'épica':'#7c6af5', 'rara':'#38bdf8', 'comum':'#5a5a78' };

    async function drawCards(ctx) {
    drawBg(ctx, '#f59e0b', '#7c6af5');
    drawBrand(ctx);
    ctx.textAlign='center';
    ctx.font='800 64px Inter'; ctx.fillStyle='#ffffff';
    ctx.fillText('Seus cards do ano', W/2, 330);
    ctx.font='400 36px Inter'; ctx.fillStyle='#8888aa';
    ctx.fillText('top 3 · raridade estilo colecionáveis', W/2, 395);

    const top3 = data.topArtists.slice(0,3);
    // layout vertical: um card grande por vez não; 3 colunas de 313px cabem
    const cw=313, ch=640, gap=25, x0=(W-3*cw-2*gap)/2, y0=470;
    for (let i=0;i<top3.length;i++) {
      const a=top3[i];
      const cx=x0+i*(cw+gap);
      const rc=RARITY_COLOR[a.rarity]||'#5a5a78';
      const grad=ctx.createLinearGradient(cx,y0,cx+cw,y0+ch);
      grad.addColorStop(0,rc+'40'); grad.addColorStop(1,'rgba(255,255,255,0.04)');
      roundRect(ctx,cx,y0,cw,ch,30);
      ctx.fillStyle=grad; ctx.fill();
      roundRect(ctx,cx,y0,cw,ch,30);
      ctx.strokeStyle=rc; ctx.lineWidth=4; ctx.stroke();
      // banner de raridade (sobre a borda superior)
      roundRect(ctx,cx+cw/2-90,y0-20,180,40,20);
      ctx.fillStyle=rc; ctx.fill();
      ctx.font='800 26px Inter'; ctx.fillStyle='#0a0a0f';
      ctx.fillText(a.rarity.toUpperCase(), cx+cw/2, y0+8);
      // foto (quadrada, ocupando a largura interna)
      const pad=20;
      if (a.thumb) {
        const img=await loadImg(a.thumb);
        if (img) {
          ctx.save();
          roundRect(ctx,cx+pad,y0+40,cw-2*pad,cw-2*pad,20); ctx.clip();
          ctx.drawImage(img,cx+pad,y0+40,cw-2*pad,cw-2*pad);
          ctx.restore();
          // rank chip sobre a foto
          roundRect(ctx,cx+pad+8,y0+48,64,44,12);
          ctx.fillStyle='rgba(10,10,15,0.87)'; ctx.fill();
          ctx.font='900 30px Inter'; ctx.fillStyle=rc; ctx.textAlign='center';
          ctx.fillText('#'+a.rank, cx+pad+8+32, y0+78);
        }
      }
      // nome (2 linhas se preciso)
      ctx.textAlign='center';
      ctx.font='800 34px Inter'; ctx.fillStyle='#ffffff';
      const nameY=y0+40+(cw-2*pad)+50;
      const nameLines=wrapText(ctx, a.artist, cw-2*pad-8).slice(0,2);
      let ny=nameY;
      for (const l of nameLines){ ctx.fillText(l, cx+cw/2, ny); ny+=40; }
      // gênero
      if (a.genre) {
        ctx.font='600 24px Inter'; ctx.fillStyle=rc;
        ctx.fillText(truncate(ctx,a.genre,cw-30), cx+cw/2, ny+2);
      }
      // stats
      ctx.font='500 25px Inter'; ctx.fillStyle='#8888aa';
      ctx.fillText(`${a.totalMinutes} min · ${shortFmt(a.playCount)} plays`, cx+cw/2, y0+ch-92);
      ctx.font='400 23px Inter'; ctx.fillStyle='#5a5a78';
      ctx.fillText(`${a.distinctTracks} faixas · ${a.distinctDays} dias`, cx+cw/2, y0+ch-58);
      // listening power
      roundRect(ctx,cx+40,y0+ch-46,cw-80,38,19);
      ctx.fillStyle=rc+'26'; ctx.fill();
      roundRect(ctx,cx+40,y0+ch-46,cw-80,38,19);
      ctx.strokeStyle=rc+'88'; ctx.lineWidth=1.5; ctx.stroke();
      ctx.font='800 26px Inter'; ctx.fillStyle=rc;
      ctx.fillText(`⚡ ${a.listeningPower}`, cx+cw/2, y0+ch-18);
    }
    ctx.textAlign='center';
    ctx.font='400 30px Inter'; ctx.fillStyle='#5a5a78';
    ctx.fillText('power = fandom 1–1000 · log de plays + diversidade', W/2, y0+640+70);
  }

  // ── F2b: top gêneros ───────────────────────────────────────────────────
  async function drawGenres(ctx) {
    drawBg(ctx, '#22d3ee', '#7c6af5');
    drawBrand(ctx);
    ctx.textAlign='center';
    ctx.font='800 64px Inter'; ctx.fillStyle='#ffffff';
    ctx.fillText('Seus gêneros', W/2, 300);
    ctx.font='400 36px Inter'; ctx.fillStyle='#8888aa';
    ctx.fillText(`${data.genresExplored} gêneros explorados em ${year}`, W/2, 365);

    const gs = data.topGenres.slice(0,5);
    const maxM = gs[0]?.share || 1;
    const rowH=170, y0=440, x0=90, w=W-180;
    gs.forEach((g,i)=>{
      const ry=y0+i*rowH;
      // barra proporcional ao share
      const barW=Math.max((g.share/maxM)*(w-40),60);
      roundRect(ctx,x0,ry,barW,rowH-34,22);
      const alpha = 0.30 - i*0.05;
      ctx.fillStyle=`rgba(34,211,238,${Math.max(alpha,0.08)})`; ctx.fill();
      roundRect(ctx,x0,ry,barW,rowH-34,22);
      ctx.strokeStyle=`rgba(34,211,238,${Math.max(0.5-i*0.08,0.15)})`; ctx.lineWidth=2; ctx.stroke();
      // rank
      ctx.textAlign='left';
      ctx.font='900 50px Inter'; ctx.fillStyle= i===0?'#22d3ee':'#5a5a78';
      ctx.fillText(`${i+1}`, x0+30, ry+80);
      // nome do gênero + subgênero dominante
      const nameX=x0+110;
      ctx.font='800 42px Inter'; ctx.fillStyle='#ffffff';
      ctx.fillText(truncate(ctx,g.genre,380), nameX, ry+64);
      const subParts=[];
      if (g.topSubgenre) subParts.push(g.topSubgenre);
      if (g.topArtist) subParts.push(`♪ ${g.topArtist}`);
      if (subParts.length) {
        ctx.font='400 27px Inter'; ctx.fillStyle='#8888aa';
        ctx.fillText(truncate(ctx,subParts.join(' · '),480), nameX, ry+106);
      }
      // share à direita
      ctx.textAlign='right';
      ctx.font='700 44px Inter'; ctx.fillStyle='#22d3ee';
      ctx.fillText(`${g.share}%`, x0+w-40, ry+70);
      ctx.font='400 25px Inter'; ctx.fillStyle='#5a5a78';
      ctx.fillText(`${g.tracks} faixas`, x0+w-40, ry+106);
    });
    ctx.textAlign='center';
    ctx.font='400 28px Inter'; ctx.fillStyle='#5a5a78';
    ctx.fillText('% = minutos do ano · ♪ = artista nº1 do gênero', W/2, y0+5*rowH+40);
    if (data.genrePhrase) {
      ctx.font='600 38px Inter'; ctx.fillStyle='#22d3ee';
      let gy=y0+5*rowH+100;
      for (const l of wrapText(ctx, data.genrePhrase, W-160)){ ctx.fillText(l, W/2, gy); gy+=50; }
    }
  }

  // ── F2c: subgêneros dominantes ─────────────────────────────────────────
  function drawSubgenres(ctx) {
    drawBg(ctx, '#a78bfa', '#22d3ee');
    drawBrand(ctx);
    ctx.textAlign='center';
    ctx.font='800 60px Inter'; ctx.fillStyle='#ffffff';
    ctx.fillText('Subgêneros dominantes', W/2, 330);
    ctx.font='400 34px Inter'; ctx.fillStyle='#8888aa';
    ctx.fillText('a textura fina do seu ano', W/2, 395);

    const ss = data.topSubgenres.slice(0,8);
    const maxM = ss[0]?.minutes || 1;
    const rowH=125, y0=470, x0=100, w=W-200;
    ss.forEach((s,i)=>{
      const ry=y0+i*rowH;
      const barW=Math.max((s.minutes/maxM)*(w-60),50);
      roundRect(ctx,x0,ry,barW,rowH-28,16);
      ctx.fillStyle=`rgba(167,139,250,${Math.max(0.28-i*0.03,0.07)})`; ctx.fill();
      ctx.textAlign='left';
      ctx.font=`${i<3?'800':'500'} ${i<3?38:32}px Inter`; ctx.fillStyle= i===0?'#a78bfa':'#ffffff';
      ctx.fillText(truncate(ctx,s.name,560), x0+24, ry+44);
      ctx.textAlign='right';
      ctx.font='400 26px Inter'; ctx.fillStyle='#5a5a78';
      ctx.fillText(`${Math.round(s.minutes/60)} h`, x0+w, ry+44);
    });
    ctx.textAlign='center';
    ctx.font='400 28px Inter'; ctx.fillStyle='#5a5a78';
    ctx.fillText('por minutos ouvidos no ano', W/2, y0+8*rowH+30);
  }

// ── F2: descobertas do ano ─────────────────────────────────────────────
  async function drawDiscoveries(ctx) {
    drawBg(ctx, '#38bdf8', '#1db954');
    drawBrand(ctx);
    const found = data.topArtists.filter(a=>a.discoveredThisYear).slice(0,6);
    ctx.textAlign='center';
    ctx.font='800 68px Inter'; ctx.fillStyle='#ffffff';
    ctx.fillText('Descobertas de '+year, W/2, 400);
    ctx.font='900 130px Inter'; ctx.fillStyle='#38bdf8';
    ctx.fillText(String(data.discoveries), W/2, 580);
    ctx.font='600 44px Inter'; ctx.fillStyle='#ffffff';
    ctx.fillText('novos artistas no seu ano', W/2, 650);
    // grid 2x3
    const cw=290, ch=380, gapx=30, gapy=30;
    const cols=3, x0=(W-cols*cw-(cols-1)*gapx)/2, y0=760;
    for (let i=0;i<Math.min(found.length,6);i++) {
      const a=found[i];
      const cx=x0+(i%cols)*(cw+gapx), cy=y0+Math.floor(i/cols)*(ch+gapy);
      roundRect(ctx,cx,cy,cw,ch,28);
      ctx.fillStyle='rgba(255,255,255,0.05)'; ctx.fill();
      roundRect(ctx,cx,cy,cw,ch,28);
      ctx.strokeStyle='#38bdf855'; ctx.lineWidth=2; ctx.stroke();
      if (a.thumb) {
        const img=await loadImg(a.thumb);
        if (img) {
          ctx.save();
          roundRect(ctx,cx+25,cy+25,cw-50,220,20); ctx.clip();
          ctx.drawImage(img,cx+25,cy+25,cw-50,220);
          ctx.restore();
        }
      }
      ctx.font='700 34px Inter'; ctx.fillStyle='#ffffff'; ctx.textAlign='center';
      ctx.fillText(truncate(ctx,a.artist,240), cx+cw/2, cy+295);
      ctx.font='400 26px Inter'; ctx.fillStyle='#38bdf8';
      ctx.fillText(`${a.playCount} plays`, cx+cw/2, cy+335);
    }
    ctx.textAlign='center';
    ctx.font='400 32px Inter'; ctx.fillStyle='#5a5a78';
    ctx.fillText('artistas cujo primeiro play foi em '+year, W/2, y0+2*(ch+gapy)+30);
  }

  // ── F2: Time Machine (ano anterior) ────────────────────────────────────
  async function drawTimeMachine(ctx) {
    const tm = data.timeMachine;
    drawBg(ctx, '#7c6af5', '#38bdf8');
    drawBrand(ctx);
    ctx.textAlign='center';
    ctx.font='800 64px Inter'; ctx.fillStyle='#ffffff';
    ctx.fillText('Time Machine', W/2, 400);
    ctx.font='500 40px Inter'; ctx.fillStyle='#8888aa';
    ctx.fillText(`${tm.year} → ${year}`, W/2, 470);

    // comparação lado a lado
    const prev=data.timeMachine, cur=data.summary;
    const rows=[
      ['Horas', `${Math.round(prev.summary.totalMinutes/60)}`, `${cur.totalHours}`, '#7c6af5'],
      ['Plays', shortFmt(prev.summary.totalPlays), shortFmt(cur.totalPlays), '#1db954'],
      ['Artistas', shortFmt(prev.summary.uniqueArtists), shortFmt(cur.uniqueArtists), '#38bdf8'],
    ];
    const boxW=380, bx1=(W-2*boxW-60)/2, bx2=bx1+boxW+60, by=560, bh=340;
    // caixas
    for (const [bx,label,accent] of [[bx1,String(tm.year),'#5a5a78'],[bx2,String(year),'#7c6af5']]) {
      roundRect(ctx,bx,by,boxW,bh,32);
      ctx.fillStyle='rgba(255,255,255,0.04)'; ctx.fill();
      roundRect(ctx,bx,by,boxW,bh,32);
      ctx.strokeStyle=accent+'66'; ctx.lineWidth=2; ctx.stroke();
      ctx.font='800 48px Inter'; ctx.fillStyle=accent;
      ctx.fillText(label, bx+boxW/2, by+70);
    }
    rows.forEach(([l,pv,cvc,color],i)=>{
      const ry=by+130+i*70;
      ctx.font='400 32px Inter'; ctx.fillStyle='#5a5a78'; ctx.textAlign='center';
      ctx.fillText(l, bx1+60, ry);
      ctx.font='700 38px Inter'; ctx.fillStyle='#aaa';
      ctx.fillText(pv, bx1+boxW/2+30, ry);
      ctx.font='700 38px Inter'; ctx.fillStyle=color;
      ctx.fillText(cvc, bx2+boxW/2+30, ry);
    });

    // destaques narrativos
    let msg=[];
    if (tm.topArtistChanged && cur && data.topArtists[0]) {
      msg.push(`Seu nº 1 mudou: ${tm.topArtist} (${tm.year}) → ${data.topArtists[0].artist} (${year})`);
    } else if (data.topArtists[0] && tm.topArtist) {
      msg.push(`${tm.topArtist} segue no topo desde ${tm.year}`);
    }
    if (tm.ageLabel && data.listeningAge && tm.ageLabel!==data.listeningAge.label) {
      msg.push(`Sua idade musical mudou de ${tm.ageLabel} para ${data.listeningAge.label}`);
    }
    ctx.font='600 40px Inter'; ctx.fillStyle='#ffffff';
    let my=1030;
    for (const m of msg.slice(0,2)) {
      const lines=wrapText(ctx,m,W-200);
      for (const l of lines){ ctx.fillText(l,W/2,my); my+=56; }
      my+=24;
    }

    // top 3 do ano passado
    ctx.font='600 36px Inter'; ctx.fillStyle='#8888aa';
    ctx.fillText(`Top 3 de ${tm.year}`, W/2, my+40);
    ctx.font='500 40px Inter'; ctx.fillStyle='#aaa';
    tm.top3.forEach((a,i)=>{ ctx.fillText(`${i+1}. ${a}`, W/2, my+100+i*56); });
  }

  // ── Compartilhar (Web Share → Instagram/WhatsApp nativo no celular) ──────
  async function share() {
    if (!canvas || sharing) return;
    sharing = true;
    try {
      const blob = await new Promise(res => canvas.toBlob(res, 'image/png'));
      if (!blob) throw new Error('falha ao gerar PNG');
      const filename = `sage-wrapped-${STORY_LIST[idx]}-${year}.png`;
      const file = new File([blob], filename, { type:'image/png' });
      // navigator.share com arquivos exige contexto seguro (HTTPS ou localhost).
      // Em http://192.168.x.x (IP na LAN) nem navigator.share existe → fallback.
      if (window.isSecureContext && navigator.canShare?.({ files:[file] })) {
        try {
          await navigator.share({
            files:[file],
            title:`Sage Wrapped ${year}`,
            text:`Meu ano em música no Sage Wrapped ${year} 🎧`,
          });
          hint = '';
          return;
        } catch (e) {
          if (e?.name === 'AbortError') return;
          // share falhou por outro motivo → cai no fallback abaixo
        }
      }
      {
        // fallback: download + WhatsApp Web com texto
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href=url; a.download=filename;
        document.body.appendChild(a); a.click(); a.remove();
        const text = encodeURIComponent(`Meu Sage Wrapped ${year}: ${data.summary.totalHours}h de música, ${data.summary.totalPlays} plays! 🎧`);
        window.open(`https://web.whatsapp.com/send?text=${text}`,'_blank');
        hint = 'Imagem baixada nas suas fotos/downloads — anexe direto no WhatsApp ou Instagram. 💡 Dica: abra o Sage pelo endereço https:// ou localhost pra compartilhar em 1 toque.';
        setTimeout(()=>{ URL.revokeObjectURL(url); hint=''; }, 15000);
      }
    } catch (e) {
      if (e?.name !== 'AbortError') hint = 'Não foi possível compartilhar: '+(e.message||e);
    } finally { sharing = false; }
  }

  function download() {
    if (!canvas) return;
    canvas.toBlob((blob)=>{
      if (!blob) return;
      const url=URL.createObjectURL(blob);
      const a=document.createElement('a');
      a.href=url; a.download=`sage-wrapped-${STORY_LIST[idx]}-${year}.png`;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(()=>URL.revokeObjectURL(url), 5000);
    },'image/png');
  }

  function onCanvasMount(node) {
    canvas = node;
    renderCurrent();
  }

  // re-render quando idx muda + reinicia timer
  $effect(() => {
    const k = STORY_LIST[idx];
    void k;
    if (show && canvas) {
      renderCurrent();
      elapsed=0; progress=0;
      if (!paused) startTimer();
    }
  });

  function keyHandler(e) {
    if (!show) return;
    if (e.key==='ArrowRight' || e.key===' ') { e.preventDefault(); next(); }
    else if (e.key==='ArrowLeft') { e.preventDefault(); prev(); }
    else if (e.key==='Escape') show=false;
  }
</script>

<svelte:window onkeydown={keyHandler} />

{#if show && data}
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="fixed inset-0 z-50 flex items-center justify-center" style="background:rgba(0,0,0,0.96)">
    <button
      class="absolute top-4 right-4 z-10"
      onclick={() => (show=false)}
      style="background:rgba(255,255,255,0.08);border:none;border-radius:12px;color:#fff;font-size:18px;padding:8px 14px;cursor:pointer"
    >✕</button>

    <!-- frame do story -->
    <!-- svelte-ignore a11y_click_events_have_key_events -->
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div class="relative flex flex-col items-center" style="max-height:100vh">

      <!-- barras de progresso -->
      <div class="flex gap-1 w-full px-2" style="max-width:360px;margin-bottom:10px">
        {#each STORY_LIST as _, i}
          <div class="flex-1 rounded-full overflow-hidden" style="height:3px;background:rgba(255,255,255,0.15)">
            <div class="h-full rounded-full transition-none" style="width:{i < idx ? 100 : i === idx ? progress*100 : 0}%;background:#fff"></div>
          </div>
        {/each}
      </div>

      <div class="relative" style="border-radius:18px;overflow:hidden;box-shadow:0 30px 100px rgba(0,0,0,0.95)">
        <canvas
          bind:this={canvas}
          width={W}
          height={H}
          style="width:min(92vw, calc(88vh * 0.5625));aspect-ratio:9/16;display:block"
          onclick={togglePause}
        ></canvas>
        <!-- zonas de tap -->
        <!-- svelte-ignore a11y_click_events_have_key_events -->
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <button class="absolute inset-y-0 left-0" style="width:30%;background:none;border:none;cursor:pointer" onclick={prev} aria-label="anterior"></button>
        <!-- svelte-ignore a11y_click_events_have_key_events -->
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <button class="absolute inset-y-0 right-0" style="width:30%;background:none;border:none;cursor:pointer" onclick={next} aria-label="próximo"></button>
      </div>

      <!-- controles -->
      <div class="flex items-center gap-3" style="margin-top:14px">
        <button
          onclick={share}
          disabled={sharing}
          style="padding:11px 26px;border-radius:13px;background:linear-gradient(90deg,#7c6af5,#1db954);color:#fff;font-size:14px;font-weight:700;border:none;cursor:pointer;opacity:{sharing?0.6:1}"
        >{sharing ? 'compartilhando…' : '⬆ Compartilhar'}</button>
        <button
          onclick={download}
          style="padding:11px 18px;border-radius:13px;background:#1e1e2e;color:#aaa;font-size:13px;border:1px solid #2a2a3e;cursor:pointer"
        >↓ PNG</button>
        <button
          onclick={togglePause}
          style="padding:11px 14px;border-radius:13px;background:#1e1e2e;color:#aaa;font-size:13px;border:1px solid #2a2a3e;cursor:pointer"
        >{paused ? '▶' : '⏸'}</button>
      </div>

      {#if hint}
        <div style="font-size:12px;color:#f59e0b;padding:8px 14px;background:rgba(245,158,11,0.1);border-radius:10px;margin-top:10px;max-width:340px;text-align:center">{hint}</div>
      {/if}

      <div style="font-size:11px;color:#5a5a78;margin-top:8px">tap nas laterais para navegar · espaço pausa</div>
    </div>
  </div>
{/if}
