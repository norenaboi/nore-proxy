<script lang="ts">
  import Playground from "../../public/pages/PlaygroundPage.svelte";
</script>

<div class="admin-playground fit-fill">
  <Playground admin />
</div>

<style>
  .admin-playground {
    --surface: var(--bg-secondary);
    --surface-raised: var(--card-bg);
    --ink: var(--text-primary);
    --muted: var(--text-secondary);
    --line: var(--border-color);
    --accent: var(--primary-dark);
    --accent-ink: var(--primary-dark);
    --accent-soft: var(--primary-light);
    --on-accent: var(--bg-secondary);
    --danger-hover: var(--danger-dark);
    --danger-soft: var(--danger-alpha-01);
    --danger-line: var(--danger-alpha-03);
    --scrim: rgb(20 14 27 / 55%);
    --shadow-sm: 0 2px 6px rgb(24 14 38 / 10%);
    --shadow-md: 0 8px 24px rgb(24 14 38 / 18%);
    --shadow-dialog: 0 20px 60px rgb(24 14 38 / 28%);
    display: flex;
    flex-direction: column;
    min-width: 0;
  }

  .admin-playground :global(.panel) {
    border: 1px solid var(--line);
    border-radius: 10px;
    background: var(--surface);
  }

  /* The admin navigation and the shared playground both use .sidebar. */
  .admin-playground :global(.sidebar) { inset: auto; width: auto; z-index: auto; }
  .admin-playground :global(aside.sidebar) { position: static; padding: 0; overflow: hidden; }
  .admin-playground :global(.composer.sidebar) { position: relative; padding: 14px; }
  .admin-playground :global(.backdrop) { z-index: 500; }
  .admin-playground :global(.dialog) { z-index: 501; }

  @media (max-width: 1024px), (max-height: 699px) {
    .admin-playground { height: max(480px, 78dvh); }
  }
</style>
