import type { APIRoute } from 'astro';
import { applyActaSync, type ActaSyncPayload } from '../../lib/acta-sync';
import { getActaSyncSecret } from '../../lib/runtime';

export const prerender = false;

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			'Content-Type': 'application/json',
			'Cache-Control': 'no-store',
		},
	});
}

function readRequestSecret(request: Request): string {
	const header = request.headers.get('x-acta-secret')?.trim();
	if (header) return header;
	const auth = request.headers.get('authorization')?.trim() ?? '';
	return auth.replace(/^Bearer\s+/i, '').trim();
}

export const POST: APIRoute = async ({ request }) => {
	const secret = getActaSyncSecret();
	const provided = readRequestSecret(request);
	if (!provided || provided !== secret) {
		return json({ error: 'No autorizado' }, 401);
	}

	let body: ActaSyncPayload;
	try {
		body = (await request.json()) as ActaSyncPayload;
	} catch {
		return json({ error: 'JSON inválido' }, 400);
	}

	const result = await applyActaSync(body);
	if (!result.ok) {
		return json({ error: result.error }, result.status);
	}

	return json(result);
};
