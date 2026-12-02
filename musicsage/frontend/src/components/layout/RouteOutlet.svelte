<script>
  import Dashboard       from '../../pages/Dashboard.svelte';
  import Recommendations from '../../pages/Recommendations.svelte';
  import Playlists       from '../../pages/Playlists.svelte';
  import NewPlaylist     from '../../pages/NewPlaylist.svelte';
  import AnalysisLibrary from '../../pages/AnalysisLibrary.svelte';
  import Downloads       from '../../pages/Downloads.svelte';
  import Logs            from '../../pages/Logs.svelte';
  import PlexStatus      from '../../pages/PlexStatus.svelte';
  import Rewind          from '../../pages/Rewind.svelte';
  import Wrapped         from '../../pages/Wrapped.svelte';

  let { page } = $props();

  const ROUTES = {
    'dashboard':         Dashboard,
    'recommendations':   Recommendations,
    'playlists':         Playlists,
    'new-playlist':      NewPlaylist,
    'analysis-library':  AnalysisLibrary,
    'downloads':         Downloads,
    'logs':              Logs,
    'plex-status':       PlexStatus,
    'rewind':            Rewind,
    'wrapped':           Wrapped,
  };

  const Component = $derived(ROUTES[page] ?? Dashboard);
</script>

<svelte:component this={Component} />
