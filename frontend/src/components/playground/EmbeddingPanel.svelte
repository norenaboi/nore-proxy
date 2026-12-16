<script lang="ts">
  import { onDestroy } from "svelte";
  import Composer from "./Composer.svelte";
  import { adminSession } from "$frontend/lib/playground/transport";
  import { generateEmbedding } from "$frontend/lib/playground/embeddings";

  let { model, readyToSend, openSettings }: {
    model: string; readyToSend: () => boolean;
    openSettings: () => void;
  } = $props();
  let input = $state("");
  let controller = $state<AbortController | null>(null);
  let result = $state<Awaited<ReturnType<typeof generateEmbedding>> | null>(null);
  let status = $state("");
  onDestroy(() => controller?.abort());

  async function submit() {
    const text = input.trim();
    if (!text || controller || !readyToSend()) return;
    const request = new AbortController();
    controller = request;
    result = null;
    status = "Generating embedding…";
    try {
      result = await generateEmbedding(adminSession, model, text, request.signal);
      status = "Embedding ready.";
    } catch (error) {
      if (request.signal.aborted) status = "Stopped.";
      else {
        status = error instanceof Error ? error.message : "The request failed.";
      }
    } finally { controller = null; }
  }
</script>

<section class="result panel" aria-label="Embedding result" aria-live="polite">
  <p>{status || "Enter text to generate an embedding."}</p>
  {#if result}
    <p>{result.dimensions} dimensions{result.tokens === null ? "" : ` · ${result.tokens} tokens`}</p>
    <code>[{result.preview.join(", ")}{result.dimensions > result.preview.length ? ", …" : ""}]</code>
  {/if}
</section>
<Composer bind:value={input} attachments={[]} allowAttachments={false} requireText
  placeholder="Enter text to embed…" streaming={!!controller} onSend={submit}
  onStop={() => controller?.abort()} onOpenSettings={openSettings}
  onAttach={() => {}} onRemoveAttachment={() => {}} />

<style>
  .result { flex: 1; min-height: 0; overflow: auto; padding: 18px; }
  .result p:first-child { margin-top: 0; }
  code { overflow-wrap: anywhere; }
</style>
