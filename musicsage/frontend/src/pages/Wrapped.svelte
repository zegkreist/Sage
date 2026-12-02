<script>
  /**
   * Wrapped — página da retrospectiva anual (estilo Spotify Wrapped).
   * Carrega /library/wrapped e abre os stories em tela cheia.
   */
  import { onMount } from 'svelte';
  import { api } from '$lib/api.js';
  import { toast } from '$lib/stores/toast.js';
  import { navigate } from '$lib/stores/router.js';
  import { users, selectedUserId } from '$lib/stores/user.js';

  import Spinner from '../components/ui/Spinner.svelte';
  import WrappedStories from '../components/data/WrappedStories.svelte';

  const YEAR = new Date().getFullYear();

  let wrapped  = $state(null);
  let loading  = $state(true);
  let showStories = $state(false);
  let userId   = $state(null);

  function fmt(n) {
    if (n == null) return '—';
    return n >= 1000 ? `${(n/1000).toFixed(1).replace('.0','')}k` : String(n);
  }
  function fmtDate(ts) {
    if (!ts) return '';
    return new Date(ts*1000).toLocaleDateString('pt-BR', { day:'2-digit', month:'short' });
  }

  async function load() {
    loading = true;
    try {
      const u = userId != null ? `&userId=${userId}` : '';
      wrapped = await api('GET', `/library/wrapped?year=${YEAR}${u}`);
    } catch (e) { toast.error(`Wrapped: ${e.message}`); }
    finally { loading = false; }
  }

  function setUserId(e) {
    userId = e.target.value ? parseInt(e.target.value,10) : null;
    selectedUserId.set(userId);
    load();
  }

  onMount(() => {
    selectedUserId.set(null);
    load();
  });
</script>

<div class="p-6 w-full min-h-full space-y-6 animate-fade-in">

  <div class="flex items-end justify-between gap-4 flex-wrap">
    <div>
      <h1 class="text-2xl font-extrabold tracking-tight">
        <span class="text-gradient">Wrapped {YEAR}</span>
      </h1>
      <p class="text-sm mt-0.5" style="color:#5a5a78">Seu ano em música — stories compartilháveis</p>
    </div>
    <div class="flex items-center gap-3 flex-wrap">
      {#if $users.length > 1}
        <select
          value={userId ?? ''}
          onchange={setUserId}
          class="rounded-lg px-3 py-1.5 text-xs border"
          style="background:#111118;border-color:#1e1e2e;color:#e0e0f0"
        >
          <option value="">Todos</option>
          {#each $users as u}<option value={u.id}>{u.name}</option>{/each}
        </select>
      {/if}
      <button
        class="text-2xs px-3 py-1.5 rounded-lg"
        style="background:var(--surface2);color:#5a5a78;border:1px solid #1e1e2e"
        onclick={() => navigate('dashboard')}
      >← Dashboard</button>
    </div>
  </div>

  {#if loading}
    <div class="flex items-center gap-3 py-16 justify-center">
      <Spinner />
      <span class="text-sm" style="color:#5a5a78">Calculando seu ano…</span>
    </div>
  {:else if wrapped}
    <!-- hero: abrir stories -->
    <!-- svelte-ignore a11y_click_events_have_key_events -->
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      class="rounded-3xl p-8 cursor-pointer transition-transform hover:scale-[1.01] flex items-center justify-between gap-6 flex-wrap"
      style="background:linear-gradient(120deg,rgba(124,106,245,0.18),rgba(29,185,84,0.12));border:1px solid rgba(124,106,245,0.3)"
      onclick={() => (showStories = true)}
      role="button"
      tabindex="0"
    >
      <div>
        <div class="text-3xl font-black" style="background:linear-gradient(90deg,#7c6af5,#1db954);-webkit-background-clip:text;background-clip:text;color:transparent">
          {wrapped.summary.totalHours} horas
        </div>
        <div class="text-sm mt-1" style="color:#aaa">
          {fmt(wrapped.summary.totalPlays)} plays · {fmt(wrapped.summary.uniqueTracks)} faixas · {fmt(wrapped.summary.uniqueArtists)} artistas
          {#if wrapped.introTrack}
            · 1ª faixa: <span class="text-white">{wrapped.introTrack.title}</span> ({fmtDate(wrapped.introTrack.playedAt)})
          {/if}
        </div>
        {#if wrapped.soundStatus}
          <div class="text-xs mt-2" style="color:#5a5a78">Status: <span style="color:#ec4899">“{wrapped.soundStatus.label}”</span></div>
        {/if}
      </div>
      <button
        class="px-6 py-3 rounded-xl font-bold text-sm"
        style="background:linear-gradient(90deg,#7c6af5,#1db954);color:#fff;border:none;cursor:pointer"
        onclick={(e) => { e.stopPropagation(); showStories = true; }}
      >▶ Ver stories</button>
    </div>

    <!-- preview rápido -->
    <div class="grid grid-cols-1 md:grid-cols-3 gap-4">
      <div class="rounded-2xl border p-4" style="background:#111118;border-color:#1e1e2e">
        <div class="text-2xs font-semibold uppercase tracking-wider mb-3" style="color:#5a5a78">Top Artistas {YEAR}</div>
        {#each (wrapped.topArtists ?? []).slice(0,5) as a, i}
          <div class="flex items-center gap-3 py-1.5">
            <span class="rank-chip {i===0?'top1':i===1?'top2':i===2?'top3':''}">{i+1}</span>
            <span class="text-sm flex-1 truncate">{a.artist}</span>
            <span class="text-2xs" style="color:#5a5a78">{fmt(a.playCount)} · ⚡{a.listeningPower}</span>
          </div>
        {/each}
      </div>
      <div class="rounded-2xl border p-4" style="background:#111118;border-color:#1e1e2e">
        <div class="text-2xs font-semibold uppercase tracking-wider mb-3" style="color:#5a5a78">Top Faixas {YEAR}</div>
        {#each (wrapped.topTracks ?? []).slice(0,5) as t, i}
          <div class="flex items-center gap-3 py-1.5">
            <span class="rank-chip {i===0?'top1':i===1?'top2':i===2?'top3':''}">{i+1}</span>
            <span class="text-sm flex-1 truncate">{t.title}</span>
            <span class="text-2xs" style="color:#5a5a78">{fmt(t.playCount)}</span>
          </div>
        {/each}
      </div>
      <div class="rounded-2xl border p-4" style="background:#111118;border-color:#1e1e2e">
        <div class="text-2xs font-semibold uppercase tracking-wider mb-3" style="color:#5a5a78">Top Álbuns {YEAR}</div>
        {#each (wrapped.topAlbums ?? []).slice(0,5) as a, i}
          <div class="flex items-center gap-3 py-1.5">
            <span class="rank-chip {i===0?'top1':i===1?'top2':i===2?'top3':''}">{i+1}</span>
            <span class="text-sm flex-1 truncate">{a.title}</span>
            <span class="text-2xs" style="color:#5a5a78">{a.tracksPlayed}/{a.tracksTotal}</span>
          </div>
        {:else}
          <div class="text-2xs py-4" style="color:#5a5a78">Nenhum álbum com ≥70% das faixas ouvidas</div>
        {/each}
      </div>
    </div>

    {#if wrapped.discoveries}
      <div class="rounded-2xl border p-4" style="background:#111118;border-color:#1e1e2e">
        <div class="text-2xs font-semibold uppercase tracking-wider mb-3" style="color:#5a5a78">Descobertas de {YEAR}</div>
        <div class="text-sm" style="color:#38bdf8">
          <span class="text-2xl font-black">{wrapped.discoveries}</span>
          <span class="ml-2" style="color:#5a5a78">novos artistas ·
          {#each (wrapped.topArtists ?? []).filter(a => a.discoveredThisYear).slice(0,5) as a}
            <span class="text-white">{a.artist}</span>{a !== wrapped.topArtists.filter(x=>x.discoveredThisYear).slice(0,5).pop() ? ', ' : ''}
          {/each}
          </span>
        </div>
      </div>
    {/if}
  {:else}
    <div class="py-16 text-center text-sm" style="color:#5a5a78">Sem dados para {YEAR}</div>
  {/if}

</div>

<WrappedStories bind:show={showStories} data={wrapped} year={YEAR} />
