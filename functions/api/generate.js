/**
 * Optional Cloudflare Pages Function: /api/generate
 * -------------------------------------------------
 * Runs on Cloudflare's free tier if you bind Workers AI as `AI`
 * in Pages Settings -> Bindings -> Workers AI (10,000 free Neurons/day).
 *
 * If no `AI` binding is configured, it cleanly returns HTTP 200 with
 * a fallback message so the frontend continues rendering 100% locally.
 */
export async function onRequestPost(context) {
  const { request, env } = context;

  try {
    const body = await request.json();
    const prompt = String(body.prompt || '').trim();
    const style = String(body.style || 'cinema');

    if (!prompt) {
      return Response.json({ error: 'Prompt is required.' }, { status: 400 });
    }

    if (!env || !env.AI) {
      return Response.json({
        mode: 'local-fallback',
        message: 'Workers AI binding not attached — using free local motion synthesizer.',
      });
    }

    const styledPrompt = `${prompt}, ${style} visual style, crisp cinematic composition, high detail, no text`;
    const result = await env.AI.run('@cf/black-forest-labs/flux-1-schnell', {
      prompt: styledPrompt,
      steps: 4,
    });

    if (result && result.image) {
      return Response.json({
        mode: 'workers-ai',
        image: `data:image/jpeg;base64,${result.image}`,
      });
    }

    return Response.json({
      mode: 'local-fallback',
      message: 'No keyframe returned — continuing with local motion synthesizer.',
    });
  } catch (err) {
    return Response.json(
      {
        mode: 'local-fallback',
        message: `Workers AI unavailable: ${err && err.message ? err.message : 'unknown error'}`,
      },
      { status: 200 }
    );
  }
}

export async function onRequestGet() {
  return Response.json({
    service: 'kinetic-studio-api',
    status: 'ok',
    note: 'POST prompt + motion payload to generate an AI keyframe via Cloudflare Workers AI (optional).',
  });
}
